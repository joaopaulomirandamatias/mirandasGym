import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuddyProgressEmailDelivery } from '../coach/buddy/progress-email-delivery.js';
import { boundPort } from './helpers.mjs';

const API = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const ORIGIN = 'https://budboost.example.test';
const ENDPOINT = '/api/buddy/progress/email';
const RECEIPT_ENDPOINT = ENDPOINT + '/webhook';
const SUBSCRIPTION_ENDPOINT = ENDPOINT + '/subscription';
const PASSWORD = 'Fixture-Training-6849';
const PILOT = { id: 'email-pilot', name: 'Pilot', email: 'pilot@example.test' };
const OUTSIDE = { id: 'email-outside', name: 'Outside', email: 'outside@example.test' };
const WEEKLY = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
const RECEIPT_GENERATION = 'e'.repeat(64);
const intercept = `globalThis.fetch = async function(url, options) {
  if (String(url) !== 'https://api.resend.com/emails') throw new Error('Unexpected request from email fixture');
  const mail = JSON.parse(options.body);
  process.send({ mail });
  if (process.env.FIXTURE_LOSE_SUMMARY_RESPONSE === '1' && mail.tags) throw new Error('Lost summary response');
  return Response.json({ id: 'edd6d09c-e289-4059-b353-db02f9120129' });
};`;

const controlledWorker = `
  const schedule = globalThis.setInterval;
  let tick;
  globalThis.setInterval = (callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    if (callback.name === 'tick' && delay === 60_000) {
      if (tick) throw new Error('Multiple email fixture workers');
      clearInterval(timer);
      tick = callback;
    }
    return timer;
  };
  process.on('message', async command => {
    if (!command.progressTick) return;
    if (tick) await tick();
    process.send({ progressTick: !!tick });
  });
`;

const progressDigestKey = secret => createHmac('sha256', secret).update('budboost-progress-email-v1').digest();
const addressDigest = (key, scope) => createHmac('sha256', key).update(JSON.stringify([scope, 'address', PILOT.email])).digest('hex');

function seedVerifiedEmail(dir, digestKey, { since, timeZone, receiptGeneration }) {
  const file = path.join(dir, 'buddy-progress-email-contacts.json');
  const verifiedAt = since - 1;
  const contact = {
    address: addressDigest(digestKey, 'buddy-progress-email'), verifiedAt, pending: null,
    preference: { cadence: 'weekly', timeZone, since: { week: since, month: null } },
    ...(receiptGeneration ? { receiptGeneration } : {}),
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, contacts: [[PILOT.id, contact]], rates: [] }), { mode: 0o600 });
  return { file, verifiedAt };
}

function signedReceipt(key, body, id = 'msg_email_fixture', at = Date.now()) {
  const timestamp = String(Math.floor(at / 1000));
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` };
}

async function startServer(t, { configured = true, pilotAccounts, allAccounts = false, outgoing = true, receiptSecret, seedDelivery, clock } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-email-'));
  const deliveryFile = path.join(dir, 'buddy-progress-email-deliveries.json');
  const env = {
    ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.example.test',
    PASSWORD_LOGIN: '1', ALLOW_GUEST: '0', INVITE_ONLY: '',
    BUDDY_ENABLED: '0', GROUP_CHALLENGES: '0', BUDDY_PROGRESS_EMAIL: outgoing ? '1' : '0',
    BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0',
    BUDDY_PROGRESS_EMAIL_FROM: configured ? 'BudBoost <buddy@example.test>' : '',
    BUDDY_PROGRESS_EMAIL_RESEND_WEBHOOK_SECRET: receiptSecret ?? '',
    BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS: allAccounts ? '1' : undefined,
    RESEND_API_KEY: configured ? 'fixture-transport-credential' : '',
  };
  delete env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS;
  const secret = randomBytes(32).toString('hex');
  if (seedDelivery) {
    const seed = await seedDelivery(secret, dir);
    if (seed) fs.writeFileSync(deliveryFile, JSON.stringify(seed), { mode: 0o600 });
  }
  if (pilotAccounts !== undefined) {
    env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS = pilotAccounts;
    fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
      users: [PILOT, OUTSIDE], creds: [], subs: [], invites: [],
    }));
  }
  const messages = [];
  const controlled = clock !== undefined;
  let child, port;
  async function nextMessage(field) {
    for await (const [message] of on(child, 'message', { close: ['exit'] })) {
      if (Object.hasOwn(message, field)) return message[field];
    }
    throw new Error('Email fixture exited before acknowledging ' + field);
  }
  function exchange(field, value) {
    const response = nextMessage(field);
    child.send({ [field]: value });
    return response;
  }
  async function at(value) {
    assert.equal(await exchange('now', value), value);
    clock = value;
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, 'exit');
    child.kill();
    await stopped;
  }
  async function restart(overrides = {}) {
    await stop();
    let stderr = '';
    const clockSupport = controlled ? ['--import', './test/fake-clock.mjs'] : [];
    const preloader = 'data:text/javascript,' + encodeURIComponent(intercept + (controlled ? controlledWorker : ''));
    child = spawn(process.execPath,
      [...clockSupport, '--import', preloader, 'server.js'],
      { cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...env, ...overrides } },
    );
    child.on('message', result => { if (result.mail) messages.push(result.mail); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    port = await boundPort(child, () => stderr);
    if (controlled) await at(clock);
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await restart();
  let cookie;
  function fixtureSession(uid = PILOT.id, version) {
    const payload = `${uid}:${(clock ?? Date.now()) + 3_600_000}:${version}`;
    return '__Host-gymsid=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }
  function request(route, { body, method = body ? 'POST' : 'GET', session = true, uid, version = 0 } = {}) {
    const activeCookie = pilotAccounts === undefined ? cookie : fixtureSession(uid, version);
    return fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
      Origin: ORIGIN,
      ...(session && activeCookie ? { Cookie: activeCookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  function callback(body, headers = {}) {
    return fetch(`http://127.0.0.1:${port}${RECEIPT_ENDPOINT}`, {
      method: 'POST', body, headers: { 'content-type': 'application/json', ...headers },
    });
  }
  if (pilotAccounts === undefined) {
    const registration = await request('/api/register/password', {
      body: { name: 'Buddy Email Fixture', password: PASSWORD, email: 'aluno@example.test' }, session: false,
    });
    assert.equal(registration.status, 200, `Registration failed: ${await registration.text()}`);
    cookie = registration.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
  }
  return { request, callback, deliveryFile, messages, restart, at, message: () => nextMessage('mail'),
    tick: () => exchange('progressTick', true) };
}

test('hooks up authenticated confirmation, explicit opt-in, and revocation when the login address changes', async t => {
  const { request, message } = await startServer(t, { allAccounts: true });
  assert.equal((await (await request('/api/config', { session: false })).json()).buddyProgressEmail, undefined);
  assert.equal((await (await request('/api/config')).json()).buddyProgressEmail, true);
  assert.equal((await request(ENDPOINT, { session: false })).status, 401);
  const initial = await (await request(ENDPOINT)).json();
  assert.equal(initial.cadence, 'off');
  assert.equal(initial.verified, false);
  assert.equal(initial.includeTotals, false);
  assert.notEqual(initial.emailMasked, 'aluno@example.test');

  assert.equal((await request(ENDPOINT, { method: 'PUT', body: WEEKLY })).status, 409);
  const pendingMail = message();
  const requested = await request(ENDPOINT + '/verify/request', { body: {} });
  assert.equal(requested.status, 202);
  const mail = await pendingMail;
  assert.deepEqual(mail.to, ['aluno@example.test']);
  assert.equal(Object.hasOwn(mail, 'tags'), false);
  const code = /[A-Za-z0-9_-]{22}/.exec(mail.text)?.[0];
  assert.ok(code);
  const confirmed = await (await request(ENDPOINT + '/verify/confirm', { body: { code } })).json();
  assert.equal(confirmed.verified, true);
  assert.equal(confirmed.cadence, 'off');
  assert.equal(confirmed.includeTotals, false);
  const optedIn = await (await request(ENDPOINT, { method: 'PUT', body: WEEKLY })).json();
  assert.equal(optedIn.cadence, 'weekly');
  assert.equal(optedIn.includeTotals, false);
  const detailed = await (await request(ENDPOINT, { method: 'PUT', body: { ...WEEKLY, includeTotals: true } })).json();
  assert.equal(detailed.includeTotals, true);
  assert.equal(Object.hasOwn(detailed, 'totalsConsent'), false);
  const savedByOldClient = await (await request(ENDPOINT, { method: 'PUT', body: WEEKLY })).json();
  assert.equal(savedByOldClient.includeTotals, true);

  for (const email of ['novo@example.test', 'aluno@example.test']) {
    assert.equal((await request('/api/account/email', { body: { email, current: PASSWORD } })).status, 200);
    const changed = await (await request(ENDPOINT)).json();
    assert.equal(changed.verified, false);
    assert.equal(changed.cadence, 'off');
    assert.equal(changed.includeTotals, false);
  }
  assert.equal((await request(ENDPOINT + '/verify/confirm', { body: { code } })).status, 400);
});

test('hide the email channel when the sender configuration is incomplete', async t => {
  const { request, callback } = await startServer(t, { configured: false, allAccounts: true });
  assert.equal((await (await request('/api/config')).json()).buddyProgressEmail, undefined);
  assert.equal((await request(ENDPOINT)).status, 404);
  assert.equal((await callback('{}')).status, 404);
});

test('the owner can reload and cancel a pending email verification after restarting the API', async t => {
  const { request, restart, message, messages } = await startServer(t, { pilotAccounts: `${PILOT.id},${OUTSIDE.id}` });
  const mail = message();
  const issued = await request(ENDPOINT + '/verify/request', { body: {} });
  assert.equal(issued.status, 202);
  const expected = await issued.json();
  assert.ok(Number.isSafeInteger(expected.expiresAt));
  assert.match(expected.verificationId, /^[a-f0-9]{64}$/);
  const code = /Código de confirmação do BudBoost: ([A-Za-z0-9_-]{22})/.exec((await mail).text)?.[1];
  assert.ok(code);

  await restart();
  assert.equal((await request(ENDPOINT, { session: false })).status, 401);
  const other = await (await request(ENDPOINT, { uid: OUTSIDE.id })).json();
  assert.equal(Object.hasOwn(other, 'expiresAt'), false);
  assert.equal(Object.hasOwn(other, 'verificationId'), false);
  assert.deepEqual(await (await request(ENDPOINT)).json(), expected);
  const cancelled = await request(ENDPOINT, { method: 'DELETE' });
  assert.equal(cancelled.status, 200);
  const { expiresAt, verificationId, ...cleared } = expected;
  assert.deepEqual(await cancelled.json(), cleared);
  assert.equal((await request(ENDPOINT + '/verify/confirm', { body: { code } })).status, 400);
  assert.equal(messages.length, 1);
});

test('the authenticated owner can unsubscribe after a restart with the sender entirely unconfigured', async t => {
  const { request, restart, message, messages } = await startServer(t, { pilotAccounts: PILOT.id });
  const config = async options => (await request('/api/config', options)).json();
  const revoke = options => request(SUBSCRIPTION_ENDPOINT, { ...options, method: 'DELETE' });
  const pending = message();
  assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 202);
  const code = /Código de confirmação do BudBoost: ([A-Za-z0-9_-]{22})/.exec((await pending).text)?.[1];
  assert.ok(code);
  assert.equal((await request(ENDPOINT + '/verify/confirm', { body: { code } })).status, 200);
  assert.equal((await request(ENDPOINT, { method: 'PUT', body: WEEKLY })).status, 200);

  await restart({
    BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_EMAIL_FROM: '', RESEND_API_KEY: '',
    BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: OUTSIDE.id,
  });
  const paused = await config();
  assert.equal(paused.buddyProgressEmail, undefined);
  assert.equal(paused.buddyProgressEmailCanRevoke, true);
  assert.equal((await config({ session: false })).buddyProgressEmailCanRevoke, undefined);
  assert.equal((await config({ uid: OUTSIDE.id })).buddyProgressEmailCanRevoke, undefined);
  const outside = await revoke({ uid: OUTSIDE.id });
  assert.equal(outside.status, 200);
  assert.deepEqual(await outside.json(), { ok: true });
  assert.equal((await config()).buddyProgressEmailCanRevoke, true);
  assert.equal((await revoke({ session: false })).status, 401);
  assert.equal((await request('/api/logout/all', { method: 'POST' })).status, 200);
  assert.equal((await revoke()).status, 401, 'the revoked session cannot remove the subscription');

  const current = { version: 1 };
  assert.equal((await request(ENDPOINT, current)).status, 404);
  assert.equal((await request(ENDPOINT, { ...current, method: 'PUT', body: WEEKLY })).status, 404);
  assert.equal((await request(ENDPOINT + '/verify/request', { ...current, body: {} })).status, 404);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await revoke(current);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true });
    assert.equal((await config(current)).buddyProgressEmailCanRevoke, undefined);
  }

  await restart();
  const resumed = await config(current);
  assert.equal(resumed.buddyProgressEmail, true);
  assert.equal(resumed.buddyProgressEmailCanRevoke, undefined);
  const { cadence, verified } = await (await request(ENDPOINT, current)).json();
  assert.deepEqual({ cadence, verified }, { cadence: 'off', verified: false });
  assert.equal((await request(ENDPOINT + '/verify/confirm', { ...current, body: { code } })).status, 400);
  assert.equal(messages.length, 1, 'no extra verification or summary was sent');
});

test('reconciles a signed HTTP receipt when outgoing email is paused, without exposing callback details', async t => {
  const key = randomBytes(32);
  const messageId = 'edd6d09c-e289-4059-b353-db02f9120129';
  const now = Date.now();
  const attemptedThrough = { week: '2026-11-29', month: null };
  const summaryUrl = `${ORIGIN}/#/central?period=week&start=2026-11-23`;
  const pending = {
    trackReceipt: true,
    subject: 'Seu resumo do Buddy está disponível', timeZone: 'America/Sao_Paulo',
    text: `Seu resumo do Buddy já está disponível no BudBoost.\n\nAbra Minha semana com Buddy\n${summaryUrl}\n\nVocê pode desligar estes e-mails nas preferências do resumo.`,
    startedAt: now - 1000, nextAt: now + 59_000, attempts: 1,
    periods: [{ period: 'week', start: '2026-11-23', through: attemptedThrough.week, since: now - 86_400_000 }],
  };
  let contactsFile;
  function seedDelivery(secret, dir) {
    const digestKey = progressDigestKey(secret);
    const { startedAt, timeZone, periods, subject, text } = pending;
    const address = addressDigest(digestKey, 'buddy-progress-email-delivery');
    contactsFile = seedVerifiedEmail(dir, digestKey, { since: periods[0].since, timeZone }).file;
    const idempotencyKey = createHmac('sha256', digestKey).update(JSON.stringify([
      'buddy-progress-email-delivery', 'idempotency', PILOT.id, address, startedAt, timeZone, periods, subject, text, 'track-receipt',
    ])).digest('hex');
    return { version: 1, accounts: [[PILOT.id, { attemptedThrough, pending: { ...pending, address, idempotencyKey } }]] };
  }
  const { callback, deliveryFile, messages, restart } = await startServer(t, {
    outgoing: false, pilotAccounts: PILOT.id, receiptSecret: `whsec_${key.toString('base64')}`, seedDelivery,
  });
  const deliveryState = JSON.parse(fs.readFileSync(deliveryFile, 'utf8'));
  const jobKey = deliveryState.accounts[0][1].pending.idempotencyKey;
  const body = JSON.stringify({
    type: 'email.delivered', created_at: new Date(now).toISOString(),
    data: { email_id: messageId, tags: { buddy_progress_job: jobKey }, to: ['private@example.test'], subject: 'Private subject' },
  }, null, 2);
  const headers = signedReceipt(key, body);
  assert.equal((await callback(body + '\n', headers)).status, 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')), deliveryState);

  const contacts = fs.readFileSync(contactsFile);
  fs.writeFileSync(contactsFile, '{');
  await restart();
  assert.equal((await callback(body, headers)).status, 503);
  assert.deepEqual(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')), deliveryState);
  fs.writeFileSync(contactsFile, contacts);

  const valid = await callback(body, headers);
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { ok: true });
  const saved = fs.readFileSync(deliveryFile, 'utf8');
  const [, account] = JSON.parse(saved).accounts[0];
  assert.equal(account.pending, null);
  assert.deepEqual(account.attemptedThrough, attemptedThrough);
  assert.equal(account.receipts[0].status, 'delivered');
  for (const value of [messageId, 'private@example.test', 'Private subject', headers['svix-signature']]) assert.ok(!saved.includes(value));
  assert.equal((await callback(body, headers)).status, 200);
  assert.equal(fs.readFileSync(deliveryFile, 'utf8'), saved);
  assert.deepEqual(messages, []);
});

const AMBIGUOUS_START = Date.parse('2026-06-01T18:00:00Z');
const FIXTURE_MESSAGE_ID = 'edd6d09c-e289-4059-b353-db02f9120129';

test('the email worker sends a saved weekly summary once and respects opt-out after restart', { timeout: 15_000 }, async t => {
  const key = randomBytes(32);
  const opens = Date.parse('2026-06-01T21:00:00Z');
  const { request, callback, deliveryFile, messages, message, at, tick, restart } = await startServer(t, {
    pilotAccounts: PILOT.id, clock: Date.parse('2026-05-30T15:00:00Z'), receiptSecret: `whsec_${key.toString('base64')}`,
  });
  const verification = message();
  assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 202);
  const code = /Código de confirmação do BudBoost: ([A-Za-z0-9_-]{22})/.exec((await verification).text)?.[1];
  assert.ok(code);
  assert.equal((await (await request(ENDPOINT + '/verify/confirm', { body: { code } })).json()).cadence, 'off');
  assert.equal((await request(ENDPOINT, { method: 'PUT', body: { ...WEEKLY, includeTotals: true } })).status, 200);
  const profile = { weekStart: 1, workouts: [
    { id: 'summary-1', d: '2026-05-29' }, { id: 'summary-2', d: '2026-05-29' },
  ] };
  const saved = await request('/api/data', { method: 'PUT', body: { state: profile, baseRev: 0 } });
  assert.equal(saved.status, 200);
  const { rev, wid } = await saved.json();
  await at(opens - 1);
  assert.equal(await tick(), true);
  assert.equal(messages.length, 1, 'only the address confirmation was sent before the window opened');
  assert.equal(fs.existsSync(deliveryFile), false);

  await at(opens);
  assert.equal(await tick(), true);
  assert.equal(messages.length, 2);
  const summary = messages[1];
  assert.deepEqual(summary.to, [PILOT.email]);
  assert.match(summary.text, /1 dia ativo e 2 sessões/);
  const url = new URL(summary.text.split('\n').find(line => line.startsWith(ORIGIN)));
  assert.equal(url.hash, '#/central?period=week&start=2026-05-25');
  const jobKey = summary.tags.find(tag => tag.name === 'buddy_progress_job')?.value;
  assert.match(jobKey, /^[0-9a-f]{64}$/);
  const row = () => new Map(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')).accounts).get(PILOT.id);
  assert.equal(row().attemptedThrough.week, '2026-05-31');
  assert.equal(row().pending, null);
  assert.equal(row().receipts[0].status, 'accepted');

  await restart();
  assert.equal(await tick(), true);
  assert.equal(messages.length, 2);
  await restart({ BUDDY_PROGRESS_EMAIL: '0' });
  assert.equal(await tick(), false);
  const event = JSON.stringify({ type: 'email.delivered', created_at: new Date(opens).toISOString(),
    data: { email_id: FIXTURE_MESSAGE_ID, tags: { buddy_progress_job: jobKey } } });
  const receipt = await callback(event, signedReceipt(key, event, 'summary-fixture', opens));
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { ok: true });
  assert.equal(row().receipts[0].status, 'delivered');
  assert.equal((await request(SUBSCRIPTION_ENDPOINT, { method: 'DELETE' })).status, 200);

  await restart();
  const next = { ...profile, workouts: [...profile.workouts, { id: 'summary-3', d: '2026-06-07' }] };
  assert.equal((await request('/api/data', { method: 'PUT', body: { state: next, baseRev: rev, baseWid: wid } })).status, 200);
  await at(Date.parse('2026-06-08T21:00:00Z'));
  assert.equal(await tick(), true);
  assert.equal(messages.length, 2);
  assert.equal(row().attemptedThrough.week, '2026-05-31');
});

test('the server retires a pending email after the configured sender changes and still accepts its receipt', async t => {
  const key = randomBytes(32);
  const { request, callback, deliveryFile, messages, at, tick, restart } = await startServer(t, {
    pilotAccounts: PILOT.id, clock: AMBIGUOUS_START, receiptSecret: `whsec_${key.toString('base64')}`,
    seedDelivery(secret, dataDir) {
      seedVerifiedEmail(dataDir, progressDigestKey(secret), {
        since: AMBIGUOUS_START - 86_400_000, timeZone: 'UTC', receiptGeneration: RECEIPT_GENERATION,
      });
    },
  });
  assert.equal((await request('/api/data', { method: 'PUT', body: {
    state: { weekStart: 1, workouts: [{ id: 'email-sender-change', d: '2026-05-31' }] }, baseRev: 0,
  } })).status, 200);
  await restart({ FIXTURE_LOSE_SUMMARY_RESPONSE: '1' });
  assert.equal(await tick(), true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from, 'BudBoost <buddy@example.test>');
  const row = () => new Map(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')).accounts).get(PILOT.id);
  const jobKey = row().pending.idempotencyKey;

  await restart({ BUDDY_PROGRESS_EMAIL_FROM: 'Equipe BudBoost <buddy@example.test>' });
  const retryAt = AMBIGUOUS_START + 60_000;
  await at(retryAt);
  assert.equal(await tick(), true);
  assert.equal(messages.length, 1);
  assert.equal(row().pending, null);
  assert.equal(row().attemptedThrough.week, '2026-05-31');
  assert.deepEqual(row().awaitingReceipts, [{ jobKey, position: 0 }]);

  const event = JSON.stringify({ type: 'email.delivered', created_at: new Date(AMBIGUOUS_START).toISOString(),
    data: { email_id: FIXTURE_MESSAGE_ID, tags: { buddy_progress_job: jobKey } } });
  const result = await callback(event, signedReceipt(key, event, 'summary-old-sender', retryAt));
  assert.equal(result.status, 200);
  assert.equal(row().receipts[0].status, 'delivered');
  assert.equal(await tick(), true);
  assert.equal(messages.length, 1);
});

async function startAmbiguousDelivery(t, delays, outgoing = false) {
  const key = randomBytes(32);
  const attempts = [];
  const server = await startServer(t, {
    outgoing, pilotAccounts: PILOT.id, receiptSecret: `whsec_${key.toString('base64')}`,
    ...(outgoing && { clock: AMBIGUOUS_START }),
    async seedDelivery(secret, dataDir) {
      const digestKey = progressDigestKey(secret);
      const since = AMBIGUOUS_START - 86_400_000;
      const { verifiedAt } = seedVerifiedEmail(dataDir, digestKey, { since, timeZone: 'UTC', receiptGeneration: RECEIPT_GENERATION });
      let at = AMBIGUOUS_START;
      const options = {
        dataDir, origin: ORIGIN, digestKey, now: () => at, receiptsEnabled: () => true,
        userIds: () => [PILOT.id], readState: () => ({ weekStart: 1, workouts: [{ d: '2026-05-31' }] }),
        destinationFor: () => ({
          email: PILOT.email, cadence: 'weekly', timeZone: 'UTC', since: { week: since }, verifiedAt,
          receiptGeneration: RECEIPT_GENERATION,
        }),
        deliver: async message => {
          attempts.push(message);
          return { outcome: 'transient', code: 'timeout' };
        },
      };
      for (const minutes of delays) {
        at = AMBIGUOUS_START + minutes * 60_000;
        await createBuddyProgressEmailDelivery(options).tick();
      }
    },
  });
  const [{ idempotencyKey: jobKey }] = attempts;
  const body = JSON.stringify({
    type: 'email.delivered', created_at: new Date(AMBIGUOUS_START).toISOString(),
    data: { email_id: FIXTURE_MESSAGE_ID, tags: { buddy_progress_job: jobKey } },
  });
  return { ...server, attempts, jobKey, receipt: () => server.callback(body, signedReceipt(key, body, undefined,
    outgoing ? AMBIGUOUS_START : Date.now())) };
}

test('records an authenticated late receipt after all ambiguous attempts and a paused restart', async t => {
  const { attempts, jobKey, deliveryFile, messages, receipt } = await startAmbiguousDelivery(t, [0, 1, 6, 36]);
  assert.deepEqual(attempts, Array(4).fill(attempts[0]));
  const before = fs.readFileSync(deliveryFile, 'utf8');
  const [, retired] = JSON.parse(before).accounts[0];
  assert.equal(retired.pending, null);
  assert.deepEqual(retired.receipts, []);
  assert.deepEqual(retired.awaitingReceipts, [{ jobKey, position: 0 }]);
  assert.equal(retired.awaitingBindings[0][0], jobKey);
  assert.match(retired.awaitingBindings[0][1], /^[a-f0-9]{64}$/);
  assert.ok(!before.includes(RECEIPT_GENERATION));
  assert.doesNotMatch(before, /@example\.test|subject|text|address/);

  const response = await receipt();
  assert.equal(response.status, 200);
  const saved = fs.readFileSync(deliveryFile, 'utf8');
  const [, delivered] = JSON.parse(saved).accounts[0];
  assert.equal(delivered.receipts[0].status, 'delivered');
  assert.equal(delivered.receipts[0].occurredAt, AMBIGUOUS_START);
  assert.equal(delivered.pending, null);
  assert.equal(Object.hasOwn(delivered, 'awaitingReceipts'), false);
  assert.equal(delivered.attemptedThrough.week, '2026-05-31');
  assert.equal(saved.includes(FIXTURE_MESSAGE_ID), false);
  assert.equal((await receipt()).status, 200);
  assert.equal(fs.readFileSync(deliveryFile, 'utf8'), saved);
  assert.deepEqual(messages, []);
});

test('a weekly receipt still associates after the account enables monthly email and outgoing delivery is paused', async t => {
  const { request, deliveryFile, messages, receipt, restart, jobKey } = await startAmbiguousDelivery(t, [0, 1, 6, 36], true);
  const row = () => new Map(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')).accounts).get(PILOT.id);
  const prior = row();
  assert.equal(prior.pending, null);
  assert.deepEqual(prior.awaitingReceipts, [{ jobKey, position: 0 }]);
  const before = await (await request(ENDPOINT)).json();
  assert.equal(before.cadence, 'weekly');
  const changed = await request(ENDPOINT, { method: 'PUT', body: { cadence: 'both', timeZone: 'UTC' } });
  assert.equal(changed.status, 200);
  const after = await changed.json();
  assert.equal(after.cadence, 'both');
  assert.equal(after.verified, true);
  assert.deepEqual(row(), prior);

  await restart({ BUDDY_PROGRESS_EMAIL: '0' });
  const delivered = await receipt();
  assert.equal(delivered.status, 200);
  assert.deepEqual(await delivered.json(), { ok: true });
  assert.equal(row().receipts[0].jobKey, jobKey);
  assert.equal(row().receipts[0].status, 'delivered');
  assert.deepEqual(row().attemptedThrough, prior.attemptedThrough);
  assert.deepEqual(messages, []);
});

test('revoking email keeps signed unknown receipts unbound even if cleaning the delivery journal fails', async t => {
  for (const [label, delays, outgoing] of [['pending attempt', [0]], ['late receipt', [0, 24 * 60]], ['active channel', [0], true]]) {
    await t.test(label, async sub => {
      const { request, deliveryFile, messages, receipt, restart } = await startAmbiguousDelivery(sub, delays, outgoing);
      const previous = fs.readFileSync(deliveryFile, 'utf8');
      const config = () => request('/api/config').then(response => response.json());
      assert.equal((await config()).buddyProgressEmailCanRevoke, true);
      fs.mkdirSync(deliveryFile + '.tmp');
      const cancel = () => request(outgoing ? ENDPOINT : SUBSCRIPTION_ENDPOINT, { method: 'DELETE' });
      const cancelled = await cancel();
      assert.equal(cancelled.status, 200);
      const body = await cancelled.json();
      assert.deepEqual(body, outgoing
        ? { emailMasked: 'p…@e…', verified: false, cadence: 'off', timeZone: null, includeTotals: false }
        : { ok: true });
      assert.equal((await config()).buddyProgressEmailCanRevoke, undefined);
      assert.equal(fs.readFileSync(deliveryFile, 'utf8'), previous);
      fs.rmdirSync(deliveryFile + '.tmp');

      await restart();
      const response = await receipt();
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(fs.readFileSync(deliveryFile, 'utf8'), previous);
      if (outgoing) {
        assert.deepEqual(await (await request(ENDPOINT)).json(), body);
        assert.equal((await cancel()).status, 200);
      }
      assert.deepEqual(messages, []);
    });
  }
});

test('only accounts explicitly in the email pilot can see, verify, or change the channel', async t => {
  const { request, messages, message } = await startServer(t, { pilotAccounts: ` ${PILOT.id}, other-pilot ` });
  const config = options => request('/api/config', options).then(response => response.json());
  assert.equal((await config()).buddyProgressEmail, true);
  const outside = await config({ uid: OUTSIDE.id });
  assert.equal(outside.signed_in, true);
  assert.equal(outside.buddyProgressEmail, undefined);
  assert.equal((await config({ session: false })).buddyProgressEmail, undefined);

  const challenge = message();
  assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 202);
  const mail = await challenge;
  assert.deepEqual(mail.to, [PILOT.email]);
  const code = /Código de confirmação do BudBoost: ([A-Za-z0-9_-]{22})/.exec(mail.text)?.[1];
  assert.ok(code);
  const protectedRoutes = [
    [ENDPOINT, { method: 'GET' }],
    [ENDPOINT, { method: 'PUT', body: WEEKLY }],
    [ENDPOINT, { method: 'DELETE' }],
    [ENDPOINT + '/verify/request', { body: {} }],
    [ENDPOINT + '/verify/confirm', { body: { code } }],
  ];
  for (const [route, options] of protectedRoutes) {
    assert.equal((await request(route, { ...options, session: false })).status, 401);
    const denied = await request(route, { ...options, uid: OUTSIDE.id });
    assert.equal(denied.status, 404);
    assert.deepEqual(await denied.json(), { code: 'buddy-progress-email-unavailable' });
  }
  assert.deepEqual(messages.map(sent => sent.to), [[PILOT.email]]);

  const confirmed = await request(ENDPOINT + '/verify/confirm', { body: { code } });
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).cadence, 'off');
  const consented = await request(ENDPOINT, { method: 'PUT', body: WEEKLY });
  assert.equal(consented.status, 200);
  assert.equal((await consented.json()).cadence, 'weekly');
  const details = await request(ENDPOINT, { method: 'PUT', body: { ...WEEKLY, includeTotals: true } });
  assert.equal(details.status, 200);
  assert.equal((await details.json()).includeTotals, true);
  const revoked = await request(ENDPOINT, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).includeTotals, false);
});

test('restarting with no email list holds previously opted-in accounts until an explicit general rollout', { timeout: 15_000 }, async t => {
  const key = randomBytes(32);
  const opens = Date.parse('2026-06-01T21:00:00Z');
  const { request, callback, deliveryFile, messages, message, at, tick, restart } = await startServer(t, {
    pilotAccounts: `${PILOT.id},${OUTSIDE.id}`, clock: Date.parse('2026-05-30T15:00:00Z'),
    receiptSecret: `whsec_${key.toString('base64')}`,
  });
  const outside = { uid: OUTSIDE.id };
  const config = options => request('/api/config', options).then(response => response.json());
  const challenge = message();
  assert.equal((await request(ENDPOINT + '/verify/request', { ...outside, body: {} })).status, 202);
  const code = /Código de confirmação do BudBoost: ([A-Za-z0-9_-]{22})/.exec((await challenge).text)?.[1];
  assert.ok(code);
  assert.equal((await request(ENDPOINT + '/verify/confirm', { ...outside, body: { code } })).status, 200);
  assert.equal((await request(ENDPOINT, { ...outside, method: 'PUT', body: WEEKLY })).status, 200);
  assert.equal((await request('/api/data', { ...outside, method: 'PUT', body: { baseRev: 0,
    state: { weekStart: 1, workouts: [{ id: 'former-pilot-summary', d: '2026-05-29' }] },
  } })).status, 200);

  await restart({ BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: PILOT.id, BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS: '1' });
  await at(opens);
  assert.equal((await config()).buddyProgressEmail, true);
  assert.equal((await config(outside)).buddyProgressEmail, undefined);
  assert.equal((await request(ENDPOINT, outside)).status, 404);
  assert.equal(await tick(), true);
  assert.equal(messages.length, 1);

  await restart({ BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: undefined });
  assert.equal((await config()).buddyProgressEmail, undefined);
  assert.equal((await config(outside)).buddyProgressEmail, undefined);
  assert.equal((await config(outside)).buddyProgressEmailCanRevoke, true);
  assert.equal((await request(ENDPOINT, outside)).status, 404);
  assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 404);
  assert.equal(await tick(), false);
  assert.equal(messages.length, 1);
  assert.equal(fs.existsSync(deliveryFile), false);

  await restart({ BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: undefined, BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS: '1' });
  assert.equal((await config()).buddyProgressEmail, true);
  assert.equal((await config(outside)).buddyProgressEmail, true);
  const status = await (await request(ENDPOINT, outside)).json();
  assert.equal(status.verified, true);
  assert.equal(status.cadence, 'weekly');
  assert.equal(await tick(), true);
  assert.equal(await tick(), true);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].to, [OUTSIDE.email]);
  const jobKey = messages[1].tags.find(tag => tag.name === 'buddy_progress_job').value;
  const journal = () => new Map(JSON.parse(fs.readFileSync(deliveryFile, 'utf8')).accounts).get(OUTSIDE.id);
  assert.equal(journal().receipts[0].status, 'accepted');

  await restart({ BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: undefined });
  assert.equal(await tick(), false);
  const event = JSON.stringify({ type: 'email.delivered', created_at: new Date(opens).toISOString(),
    data: { email_id: FIXTURE_MESSAGE_ID, tags: { buddy_progress_job: jobKey } } });
  assert.equal((await callback(event, signedReceipt(key, event, 'missing-pilot-receipt', opens))).status, 200);
  assert.equal(journal().receipts[0].status, 'delivered');
  assert.equal((await request(SUBSCRIPTION_ENDPOINT, { ...outside, method: 'DELETE' })).status, 200);
  assert.equal((await config(outside)).buddyProgressEmailCanRevoke, undefined);
  assert.equal(messages.length, 2);
});

test('an invalid email pilot list disables the channel even with general availability requested', async t => {
  for (const [label, value] of [
    ['empty list', ''],
    ['missing segment', PILOT.id + ','],
    ['invalid account ID', PILOT.id + ', outside invalid'],
    ['account ID too long', PILOT.id + ',' + 'a'.repeat(129)],
  ]) {
    await t.test(label, async sub => {
      const { request, messages } = await startServer(sub, { pilotAccounts: value, allAccounts: true });
      const config = await (await request('/api/config')).json();
      assert.equal(config.signed_in, true);
      assert.equal(config.buddyProgressEmail, undefined);
      assert.equal((await request(ENDPOINT)).status, 404);
      assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 404);
      assert.deepEqual(messages, []);
    });
  }
});
