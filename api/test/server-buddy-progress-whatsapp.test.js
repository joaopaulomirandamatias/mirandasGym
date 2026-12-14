import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort, eventually } from './helpers.mjs';

const base = '/api/buddy/progress/whatsapp';
const webhook = base + '/webhook';
const subscription = base + '/subscription';
const origin = 'https://budboost.test';
const business = '+12025550100';
const recipient = '+12025550112';
const pilot = 'wa-user-a';
const outside = 'wa-user-b';
const wabaId = '100000001234';
const numberId = '100000005678';
const appSecret = 'a'.repeat(32);
const verifyToken = 'b'.repeat(48);
const sign = body => 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');
const evolutionOrigin = 'https://evolution.example.test';
const evolutionInstance = 'budboost-fixture';
const messageId = 'wamid.SERVER_TICK_FIXTURE';
const blockExternalFetch = 'globalThis.fetch = async () => { throw new Error("Unexpected provider call from WhatsApp fixture"); };';
const controlledWorker = `
  const realInterval = globalThis.setInterval;
  let scheduled;
  let finishNotice;
  globalThis.setInterval = (callback, delay, ...args) => {
    const timer = realInterval(callback, delay, ...args);
    if (callback.name === 'tick' && delay === 60_000) {
      if (scheduled) throw new Error('More than one progress scheduled worker');
      clearInterval(timer);
      scheduled = callback;
    }
    return timer;
  };
  process.on('message', async command => {
    if (command.completeNotice) {
      const finish = finishNotice;
      finishNotice = undefined;
      finish?.();
      process.send({ completeNotice: !!finish });
      return;
    }
    if (!command.progressTick) return;
    if (scheduled) await scheduled();
    process.send({ progressTick: !!scheduled });
  });
  globalThis.fetch = async (url, options) => {
    const instance = process.env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE;
    const endpoint = ${JSON.stringify(evolutionOrigin + '/message/sendTemplate/')} + instance;
    if (String(url) !== endpoint) throw new Error('Unexpected provider origin');
    process.send({ notice: { method: options.method, body: JSON.parse(options.body) } });
    const id = ${JSON.stringify(messageId)} + (instance === ${JSON.stringify(evolutionInstance)} ? '' : '_OTHER');
    const response = Response.json({ key: { id } }, { status: 201 });
    if (process.env.FIXTURE_HOLD_WHATSAPP_NOTICE !== '1') return response;
    options.signal.addEventListener('abort', () => process.send({ noticeAborted: true }), { once: true });
    // Evolution can already have accepted a message while the API is still awaiting its response.
    return new Promise(resolve => { finishNotice = () => resolve(response); });
  };
`;

async function start(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-whatsapp-test-'));
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dataDir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({
    users: [{ id: pilot, name: 'A' }, { id: outside, name: 'B' }], creds: [], subs: [], invites: [],
  }));
  let child;
  let url;
  let clock = options.clock;
  const controlled = clock !== undefined;
  const notices = [];
  let aborted = 0;
  function exchange(command) {
    const [field] = Object.keys(command);
    const running = child;
    return new Promise((resolve, reject) => {
      const response = message => {
        if (!Object.hasOwn(message, field)) return;
        running.off('message', response);
        running.off('exit', exited);
        resolve(message[field]);
      };
      const exited = () => {
        running.off('message', response);
        reject(new Error('WhatsApp fixture exited before acknowledging the worker'));
      };
      running.on('message', response);
      running.once('exit', exited);
      running.send(command);
    });
  }
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  }
  async function restart({ enabled = true, pilotAccounts, webhookConfigured = true, businessNumber = business,
    metaNumber = numberId, instance = evolutionInstance } = { pilotAccounts: pilot }) {
    await stop();
    const env = {
      ...process.env, DATA_DIR: dataDir, PORT: '0', ORIGIN: origin,
      BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0',
      BUDDY_PROGRESS_WHATSAPP: enabled ? '1' : '0',
      BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER: businessNumber,
      BUDDY_PROGRESS_WHATSAPP_META_WABA_ID: wabaId,
      BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID: metaNumber,
      BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET: appSecret,
      BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN: verifyToken,
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN: evolutionOrigin,
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE: instance,
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY: 'fixture-only',
      BUDDY_PROGRESS_WHATSAPP_TEMPLATE: 'budboost_resumo',
      BUDDY_PROGRESS_WHATSAPP_LANGUAGE: 'pt_BR',
      FIXTURE_HOLD_WHATSAPP_NOTICE: options.holdNotice ? '1' : '0',
    };
    if (!webhookConfigured) {
      delete env.BUDDY_PROGRESS_WHATSAPP_META_WABA_ID;
      delete env.BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID;
      delete env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET;
      delete env.BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN;
    }
    delete env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS;
    if (pilotAccounts !== undefined) env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS = pilotAccounts;
    const support = controlled ? ['--import', './test/fake-clock.mjs'] : [];
    const preloader = 'data:text/javascript,' + encodeURIComponent(controlled ? controlledWorker : blockExternalFetch);
    child = spawn(process.execPath, [...support, '--import', preloader, 'server.js'], {
      cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe', ...(controlled ? ['ipc'] : [])],
    });
    let log = '';
    child.stdout.on('data', part => log += String(part));
    child.stderr.on('data', part => log += String(part));
    if (controlled) child.on('message', message => {
      if (message.notice) notices.push(message.notice);
      if (message.noticeAborted) aborted++;
    });
    url = 'http://127.0.0.1:' + await boundPort(child, () => log);
    if (controlled) assert.equal(await exchange({ now: clock }), clock);
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await restart({ pilotAccounts: pilot, ...options });
  function session(uid) {
    const payload = uid + ':' + ((clock ?? Date.now()) + 3_600_000) + ':0';
    return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }
  async function call(method, route, { uid, body, signature, callerOrigin = origin, bearer = false } = {}) {
    const bytes = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { Origin: callerOrigin };
    if (uid && bearer) headers.Authorization = 'Bearer ' + session(uid);
    else if (uid) headers.Cookie = '__Host-gymsid=' + session(uid);
    if (bytes !== undefined) headers['Content-Type'] = 'application/json';
    if (signature) headers['X-Hub-Signature-256'] = signature;
    const response = await fetch(url + route, {
      method, headers, body: bytes,
    });
    const data = response.headers.get('Content-Type')?.includes('application/json')
      ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  return {
    call, dataDir, restart, notices,
    tick: () => exchange({ progressTick: true }),
    completeNotice: () => exchange({ completeNotice: true }),
    aborted: () => aborted,
    async at(now) {
      assert.equal(await exchange({ now }), now);
      clock = now;
    },
  };
}

function metaMessage(text, from = recipient.slice(1), at = Date.now(), metaNumber = numberId) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{
    field: 'messages',
    value: { metadata: { phone_number_id: metaNumber }, messages: [{
      id: 'wamid.TEST_01', from, timestamp: String(Math.floor(at / 1000)), type: 'text', text: { body: text },
    }] },
  }] }] });
}

function metaReceipt(id, status, from = recipient.slice(1), metaNumber = numberId) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{
    field: 'messages',
    value: { metadata: { phone_number_id: metaNumber }, statuses: [{ id, status, recipient_id: from }] },
  }] }] });
}

test('authenticates Meta over raw bytes and separates a confirmed number from consent', async t => {
  const { call, dataDir } = await start(t, { pilotAccounts: `${pilot},${outside}` });
  const uid = 'wa-user-a';
  const other = 'wa-user-b';
  assert.equal((await call('GET', '/api/config')).data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', '/api/config', { uid })).data.buddyProgressWhatsApp, true);
  assert.equal((await call('GET', base)).status, 401);
  const challengeQuery = '?' + new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '629832',
  });
  assert.deepEqual(await call('GET', webhook + challengeQuery), { status: 200, data: '629832' });
  assert.equal((await call('PUT', base, { uid, body: { cadence: 'weekly', timeZone: 'America/Sao_Paulo' } })).status, 409);
  const issued = await call('POST', base + '/verify/request', { uid, body: { phone: recipient } });
  assert.equal(issued.status, 202);
  assert.equal(issued.data.verificationPending, true);
  assert.equal(issued.data.phoneMasked, null);
  const link = new URL(issued.data.challenge.url);
  assert.equal(link.origin, 'https://wa.me');
  assert.equal(link.pathname, '/' + business.slice(1));
  const text = link.searchParams.get('text');
  const batch = JSON.parse(metaMessage(text));
  batch.entry[0].changes[0].value.messages.unshift(...Array.from({ length: 70 }, (_, index) => ({
    id: 'wamid.BATCH_' + index, from: recipient.slice(1),
    timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'x'.repeat(4096) },
  })));
  const body = JSON.stringify(batch);
  assert.ok(Buffer.byteLength(body) > 256 * 1024);
  const unmatched = metaMessage(text, '12025550113');
  assert.equal((await call('POST', webhook, { body, uid })).status, 401);
  assert.equal((await call('POST', webhook, { body: body + '\n', signature: sign(body) })).status, 401);
  assert.equal((await call('POST', webhook, { body: unmatched, signature: sign(unmatched) })).status, 200);
  assert.equal((await call('GET', base, { uid })).data.verified, false);
  assert.equal((await call('POST', webhook, { body, signature: sign(body), callerOrigin: 'https://meta.example' })).status, 200);
  assert.deepEqual((await call('GET', base, { uid })).data, {
    cadence: 'off', timeZone: null, verified: true, phoneMasked: '•••• 0112', verificationPending: false,
  });
  assert.equal((await call('GET', base, { uid: other })).data.verified, false);
  const put = await call('PUT', base, { uid, body: { cadence: 'both', timeZone: 'America/Sao_Paulo' } });
  assert.equal(put.status, 200);
  assert.equal(put.data.cadence, 'both');
  const stored = fs.readFileSync(path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'), 'utf8');
  assert.equal(stored.includes(recipient), false);
  assert.equal(stored.includes(text), false);
  const optOut = metaMessage('SAIR');
  assert.equal((await call('POST', webhook, { body: optOut, signature: sign(optOut) })).status, 200);
  assert.deepEqual((await call('GET', base, { uid })).data, {
    cadence: 'off', timeZone: null, verified: false, phoneMasked: null, verificationPending: false,
  });
  assert.equal((await call('POST', webhook, { body, signature: sign(body) })).status, 200);
  assert.equal((await call('GET', base, { uid })).data.verified, false);
});

test('pausing outgoing notices preserves the configured Meta callback for opt-out', async t => {
  const { call } = await start(t, { enabled: false });
  const uid = 'wa-user-a';
  assert.equal((await call('GET', '/api/config', { uid })).data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', base, { uid })).status, 404);
  const optOut = metaMessage('SAIR');
  assert.deepEqual(await call('POST', webhook, { body: optOut, signature: sign(optOut) }), { status: 200, data: { ok: true } });
});

test('the app revokes subscriptions outside the pilot and with delivery and the webhook offline', { timeout: 15_000 }, async t => {
  const enrollmentAt = Date.parse('2026-05-30T15:00:00Z');
  const deliveryOpens = Date.parse('2026-06-01T21:00:00Z');
  const approved = `${pilot},${outside}`;
  const { call, restart, notices, tick, at } = await start(t, { clock: enrollmentAt, pilotAccounts: approved });
  const webhookEvent = body => call('POST', webhook, { body, signature: sign(body) });
  const revoke = uid => call('DELETE', subscription, { uid });
  const config = async uid => (await call('GET', '/api/config', { uid })).data;
  const issue = async (uid, phone) => {
    const issued = await call('POST', base + '/verify/request', { uid, body: { phone } });
    assert.equal(issued.status, 202);
    return new URL(issued.data.challenge.url).searchParams.get('text');
  };
  const revoked = { status: 200, data: { ok: true } };
  const outsidePhone = '+12025550113';
  const pendingCode = await issue(outside, outsidePhone);
  const pilotCode = await issue(pilot, recipient);
  assert.equal((await webhookEvent(metaMessage(pilotCode, undefined, enrollmentAt))).status, 200);
  assert.equal((await call('PUT', base, { uid: pilot, body: { cadence: 'weekly', timeZone: 'America/Sao_Paulo' } })).status, 200);
  const profile = { weekStart: 1, workouts: [{ id: 'w1', d: '2026-05-29' }] };
  assert.equal((await call('PUT', '/api/data', { uid: pilot, body: { state: profile, baseRev: 0 } })).status, 200);

  await restart({ pilotAccounts: pilot });
  const excluded = await config(outside);
  assert.equal(excluded.buddyProgressWhatsApp, undefined);
  assert.equal(excluded.buddyProgressWhatsAppCanRevoke, true);
  assert.equal((await call('DELETE', base, { uid: outside })).status, 404);
  assert.deepEqual(await revoke(outside), revoked);
  assert.equal((await config(outside)).buddyProgressWhatsAppCanRevoke, undefined);
  assert.equal((await config(pilot)).buddyProgressWhatsAppCanRevoke, true);

  await restart({ enabled: false, webhookConfigured: false });
  const paused = await config(pilot);
  assert.equal(paused.buddyProgressWhatsApp, undefined);
  assert.equal(paused.buddyProgressWhatsAppCanRevoke, true);
  assert.equal((await config()).buddyProgressWhatsAppCanRevoke, undefined);
  assert.deepEqual(await revoke(), { status: 401, data: { error: 'not signed in' } });
  assert.equal((await call('DELETE', base, { uid: pilot })).status, 404);
  assert.equal((await call('DELETE', subscription, { uid: pilot, callerOrigin: 'https://unrelated.example' })).status, 403);
  assert.equal((await config(pilot)).buddyProgressWhatsAppCanRevoke, true);
  assert.deepEqual(await call('DELETE', subscription, { uid: pilot, callerOrigin: 'capacitor://localhost', bearer: true }), revoked);
  assert.deepEqual(await revoke(pilot), revoked);
  assert.equal((await config(pilot)).buddyProgressWhatsAppCanRevoke, undefined);
  assert.equal(await tick(), false);

  await restart({ pilotAccounts: approved });
  assert.equal((await webhookEvent(metaMessage(pendingCode, outsidePhone.slice(1), enrollmentAt))).status, 200);
  for (const uid of [pilot, outside]) {
    const state = (await call('GET', base, { uid })).data;
    assert.equal(state.verified, false);
    assert.equal(state.verificationPending, false);
    assert.equal(state.cadence, 'off');
  }
  await at(deliveryOpens);
  assert.equal(await tick(), true);
  assert.deepEqual(notices, []);
});

test('revocation returns the bounded persistence error when its store is unreadable', async t => {
  const { call, dataDir } = await start(t, { enabled: false, webhookConfigured: false });
  fs.writeFileSync(path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'), '{invalid');
  assert.deepEqual(await call('DELETE', subscription, { uid: pilot }), {
    status: 503, data: { code: 'buddy-progress-whatsapp-unavailable' },
  });
});

test('the scheduled worker sends once across a restart and accepts signed receipts while paused', { timeout: 15_000 }, async t => {
  const enrollmentAt = Date.parse('2026-05-30T15:00:00Z');
  const deliveryOpens = Date.parse('2026-06-01T21:00:00Z');
  const { call, dataDir, restart, notices, tick, at } = await start(t, { pilotAccounts: pilot, clock: enrollmentAt });
  const webhookEvent = body => call('POST', webhook, { body, signature: sign(body) });
  const issued = await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } });
  assert.equal(issued.status, 202);
  const code = new URL(issued.data.challenge.url).searchParams.get('text');
  assert.equal((await webhookEvent(metaMessage(code, undefined, enrollmentAt))).status, 200);
  assert.equal((await call('GET', base, { uid: pilot })).data.cadence, 'off');
  const timeZone = 'America/Sao_Paulo';
  assert.equal((await call('PUT', base, { uid: pilot, body: { cadence: 'weekly', timeZone } })).status, 200);

  const profile = { weekStart: 1, workouts: [{ id: 'w1', d: '2026-05-29' }] };
  const saved = await call('PUT', '/api/data', { uid: pilot, body: { state: profile, baseRev: 0 } });
  assert.equal(saved.status, 200);
  await at(deliveryOpens - 1);
  assert.equal(await tick(), true);
  assert.deepEqual(notices, []);
  await at(deliveryOpens);
  assert.equal(await tick(), true);
  assert.deepEqual(notices, [{
    method: 'POST', body: { number: recipient.slice(1), name: 'budboost_resumo', language: 'pt_BR', components: [] },
  }]);
  const journal = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const readAttempt = () => new Map(JSON.parse(fs.readFileSync(journal, 'utf8')).accounts).get(pilot);
  assert.equal(readAttempt().attemptedThrough.week, '2026-05-31');
  assert.equal(readAttempt().attempts[0].status, 'accepted');

  await restart({ pilotAccounts: pilot });
  assert.equal(await tick(), true);
  assert.equal(notices.length, 1);
  const contactsFile = path.join(dataDir, 'buddy-progress-whatsapp-contacts.json');
  const savedContacts = contactsFile + '.fixture';
  const delivery = metaReceipt(messageId, 'delivered');
  fs.renameSync(contactsFile, savedContacts);
  fs.mkdirSync(contactsFile);
  try {
    await restart({ enabled: false, businessNumber: '' });
    assert.equal(await tick(), false);
    assert.equal((await call('GET', base, { uid: pilot })).status, 404);
    assert.equal((await call('POST', webhook, { body: delivery })).status, 401);
    assert.equal((await webhookEvent(metaReceipt(messageId, 'delivered', '12025550113'))).status, 200);
    assert.equal((await webhookEvent(metaReceipt('wamid.UNKNOWN', 'delivered'))).status, 200);
    assert.deepEqual(await webhookEvent(delivery), { status: 503, data: {
      code: 'buddy-progress-whatsapp-unavailable', error: 'buddy-progress-whatsapp-unavailable',
    } });
    assert.equal(readAttempt().attempts[0].status, 'accepted');
  } finally {
    fs.rmdirSync(contactsFile);
    fs.renameSync(savedContacts, contactsFile);
  }
  assert.deepEqual(await webhookEvent(delivery), { status: 200, data: { ok: true } });
  assert.equal(readAttempt().attempts[0].status, 'delivered');
  assert.equal(notices.length, 1);

  await restart({ pilotAccounts: undefined });
  assert.equal(await tick(), false);
  const configWithoutList = (await call('GET', '/api/config', { uid: pilot })).data;
  assert.equal(configWithoutList.buddyProgressWhatsApp, undefined);
  assert.equal(configWithoutList.buddyProgressWhatsAppCanRevoke, true);
  assert.equal((await webhookEvent(delivery)).status, 200);
  assert.equal(readAttempt().attempts[0].status, 'delivered');

  await restart({ pilotAccounts: outside });
  assert.equal((await call('GET', base, { uid: pilot })).status, 404);
  const read = metaReceipt(messageId, 'read');
  assert.equal((await webhookEvent(read)).status, 200);
  assert.equal(readAttempt().attempts[0].status, 'read');
  assert.equal((await webhookEvent(metaMessage('SAIR', undefined, deliveryOpens))).status, 200);
  assert.deepEqual(readAttempt().attempts, []);
  assert.equal((await webhookEvent(read)).status, 200);
  assert.deepEqual(readAttempt().attempts, []);

  await restart({ pilotAccounts: pilot });
  assert.equal((await call('GET', base, { uid: pilot })).data.verified, false);
  const nextProfile = { ...profile, workouts: [...profile.workouts, { id: 'w2', d: '2026-06-07' }] };
  const updated = await call('PUT', '/api/data', {
    uid: pilot, body: { state: nextProfile, baseRev: saved.data.rev, baseWid: saved.data.wid },
  });
  assert.equal(updated.status, 200);
  await at(Date.parse('2026-06-08T21:00:00Z'));
  assert.equal(await tick(), true);
  assert.equal(notices.length, 1);
});

for (const change of ['add monthly', 'remove weekly', 'SAIR']) {
  test(`an in-flight weekly WhatsApp notice respects ${change}`, { timeout: 15_000 }, async t => {
    const enrollment = Date.parse('2026-05-30T15:00:00Z');
    const opens = Date.parse('2026-06-01T21:00:00Z');
    const { call, dataDir, notices, tick, at, aborted, completeNotice, restart } = await start(t, { clock: enrollment, holdNotice: true });
    const signed = body => call('POST', webhook, { body, signature: sign(body) });
    const preference = cadence => call('PUT', base, { uid: pilot, body: { cadence, timeZone: 'America/Sao_Paulo' } });
    const journal = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
    const row = () => new Map(JSON.parse(fs.readFileSync(journal, 'utf8')).accounts).get(pilot);
    const issued = await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } });
    assert.equal(issued.status, 202);
    const code = new URL(issued.data.challenge.url).searchParams.get('text');
    assert.equal((await signed(metaMessage(code, undefined, enrollment))).status, 200);
    assert.equal((await preference('weekly')).status, 200);
    assert.equal((await call('PUT', '/api/data', { uid: pilot, body: { baseRev: 0,
      state: { weekStart: 1, workouts: [{ id: 'summary-during-preference-edit', d: '2026-05-29' }] },
    } })).status, 200);

    await at(opens);
    const sending = tick();
    await eventually(() => notices.length === 1);
    assert.equal(row().attempts[0].status, 'ambiguous');
    const modified = change === 'SAIR' ? await signed(metaMessage('SAIR', undefined, opens))
      : await preference(change === 'add monthly' ? 'both' : 'monthly');
    assert.equal(modified.status, 200);
    assert.deepEqual(await signed(metaReceipt(messageId, 'delivered')), { status: 200, data: { ok: true } });
    assert.equal(await completeNotice(), true);
    assert.equal(await sending, true);
    assert.equal(aborted(), change === 'add monthly' ? 0 : 1);
    const afterSend = row().attempts;
    if (change === 'add monthly') assert.equal(afterSend[0].status, 'delivered');

    await restart({ enabled: false });
    assert.deepEqual(await signed(metaReceipt(messageId, 'read')), { status: 200, data: { ok: true } });
    if (change === 'add monthly') {
      assert.equal(row().attempts[0].status, 'read');
      assert.match(row().attempts[0].message, /^[a-f0-9]{64}$/);
    } else if (change === 'remove weekly') {
      assert.equal(row().attempts[0].status, 'ambiguous');
      assert.equal(row().attempts[0].message, null);
      assert.deepEqual(row().attempts, afterSend);
    } else {
      assert.deepEqual(row().attempts, []);
    }
    assert.deepEqual(row().attemptedThrough, { week: '2026-05-31', month: null });
    await restart();
    assert.equal(await tick(), true);
    assert.equal(notices.length, 1);
  });
}

test('SAIR keeps receipts from the prior confirmation unbound even after failed cleanup and the same number reconnects', { timeout: 15_000 }, async t => {
  const enrollmentAt = Date.parse('2026-05-30T15:00:00Z');
  const firstSend = Date.parse('2026-06-01T21:00:00Z');
  const nextSend = Date.parse('2026-06-08T21:00:00Z');
  const { call, dataDir, restart, notices, tick, at } = await start(t, { clock: enrollmentAt });
  const signed = body => call('POST', webhook, { body, signature: sign(body) });
  const get = () => call('GET', base, { uid: pilot });
  const preference = (timeZone = 'America/Sao_Paulo') => call('PUT', base, { uid: pilot, body: { cadence: 'weekly', timeZone } });
  const journal = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const row = () => new Map(JSON.parse(fs.readFileSync(journal, 'utf8')).accounts).get(pilot);
  async function enroll(when) {
    await at(when);
    const issued = await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } });
    assert.equal(issued.status, 202);
    const code = new URL(issued.data.challenge.url).searchParams.get('text');
    assert.equal((await signed(metaMessage(code, undefined, when))).status, 200);
    assert.equal((await get()).data.cadence, 'off');
    assert.equal((await preference()).status, 200);
  }

  await enroll(enrollmentAt);
  const saved = await call('PUT', '/api/data', { uid: pilot, body: { baseRev: 0,
    state: { weekStart: 1, workouts: [{ id: 'old', d: '2026-05-29' }, { id: 'new', d: '2026-06-07' }] },
  } });
  assert.equal(saved.status, 200);
  await at(firstSend);
  assert.equal(await tick(), true);
  assert.equal(notices.length, 1);
  const [accepted] = row().attempts;
  assert.equal(accepted.status, 'accepted');
  assert.match(accepted.receiptGeneration, /^[a-f0-9]{64}$/);

  fs.mkdirSync(journal + '.tmp');
  try {
    const cancelled = await signed(metaMessage('SAIR', undefined, firstSend));
    assert.deepEqual(cancelled, { status: 200, data: { ok: true } });
    assert.equal((await get()).data.verified, false);
    assert.deepEqual(row().attempts, [accepted]);
  } finally { fs.rmdirSync(journal + '.tmp'); }
  const late = metaReceipt(messageId, 'delivered');
  assert.equal((await signed(late)).status, 200);
  assert.deepEqual(row().attempts, [accepted]);

  await enroll(firstSend + 60_000);
  await restart({ enabled: false });
  assert.equal((await signed(late)).status, 200);
  assert.deepEqual(row().attempts, [accepted]);
  assert.equal(row().attemptedThrough.week, '2026-05-31');
  await restart({ pilotAccounts: pilot, instance: 'new-instance-for-same-official-number' });
  assert.equal(await tick(), true);
  assert.equal(notices.length, 1);

  await at(nextSend);
  assert.equal(await tick(), true);
  assert.equal(notices.length, 2);
  const [, current] = row().attempts;
  assert.equal(current.status, 'accepted');
  assert.notEqual(current.receiptGeneration, accepted.receiptGeneration);
  assert.equal(current.receiptScope, accepted.receiptScope);
  assert.equal((await preference('UTC')).status, 200);
  await restart({ enabled: false });
  assert.equal((await signed(late)).status, 200);
  assert.equal((await signed(metaReceipt(messageId + '_OTHER', 'delivered'))).status, 200);
  assert.deepEqual(row().attempts, [accepted, { ...current, status: 'delivered' }]);
  assert.equal(row().attemptedThrough.week, '2026-06-07');
  assert.equal(notices.length, 2);
});

test('changing the official WhatsApp number suspends summaries even when the prior number returns', { timeout: 15_000 }, async t => {
  const enrollmentAt = Date.parse('2026-05-30T15:00:00Z');
  const opens = Date.parse('2026-06-01T21:00:00Z');
  const { call, dataDir, restart, notices, tick, at } = await start(t, { pilotAccounts: pilot, clock: enrollmentAt });
  const signed = body => call('POST', webhook, { body, signature: sign(body) });
  const request = () => call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } });
  const get = () => call('GET', base, { uid: pilot });
  const preference = () => call('PUT', base, { uid: pilot, body: { cadence: 'weekly', timeZone: 'America/Sao_Paulo' } });
  const journal = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const row = () => new Map(JSON.parse(fs.readFileSync(journal, 'utf8')).accounts).get(pilot);
  const contactsFile = path.join(dataDir, 'buddy-progress-whatsapp-contacts.json');
  const binding = () => JSON.parse(fs.readFileSync(contactsFile, 'utf8')).sender;
  const expectedSuspension = { verified: false, cadence: 'off', timeZone: null, phoneMasked: null,
    verificationPending: false, reverificationRequired: true };

  const old = await request();
  const oldLink = new URL(old.data.challenge.url);
  assert.equal(oldLink.pathname, '/' + business.slice(1));
  assert.equal((await signed(metaMessage(oldLink.searchParams.get('text'), undefined, enrollmentAt))).status, 200);
  assert.equal((await preference()).status, 200);
  const original = await call('PUT', '/api/data', { uid: pilot, body: { baseRev: 0,
    state: { weekStart: 1, workouts: [{ id: 'one', d: '2026-05-29' }, { id: 'two', d: '2026-06-07' }, { id: 'three', d: '2026-06-12' }] },
  } });
  assert.equal(original.status, 200);
  await at(opens);
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(row().attemptedThrough.week, '2026-05-31');
  const firstBinding = binding();

  await restart({ pilotAccounts: pilot, instance: 'same-number-new-instance' });
  assert.deepEqual(binding(), firstBinding);
  assert.equal((await get()).data.cadence, 'weekly');
  const newMeta = '100000001010';
  // Just observing the new complete configuration must be sufficient, without a settings request or worker tick.
  await restart({ enabled: false, businessNumber: '+12025550109', metaNumber: newMeta });
  assert.notEqual(binding().generation, firstBinding.generation);
  assert.equal((await signed(metaMessage('SAIR', undefined, opens))).status, 200);
  assert.equal((await signed(metaReceipt(messageId, 'delivered', undefined, newMeta))).status, 200);
  assert.equal(row().attempts[0].status, 'accepted');

  await restart({ pilotAccounts: pilot });
  assert.equal(binding().identity, firstBinding.identity);
  assert.notEqual(binding().generation, firstBinding.generation);
  assert.deepEqual((await get()).data, expectedSuspension);
  assert.equal((await preference()).status, 409);
  assert.equal((await call('GET', '/api/config', { uid: pilot })).data.buddyProgressWhatsAppCanRevoke, true);
  assert.equal((await signed(metaReceipt(messageId, 'delivered'))).status, 200);
  assert.equal(row().attempts[0].status, 'delivered');
  await at(Date.parse('2026-06-08T21:00:00Z'));
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(row().attemptedThrough.week, '2026-05-31');

  const current = await request();
  assert.equal(current.status, 202);
  const currentLink = new URL(current.data.challenge.url);
  const now = Date.parse('2026-06-08T21:00:00Z');
  assert.equal((await signed(metaMessage(oldLink.searchParams.get('text'), undefined, now))).status, 200);
  assert.equal((await get()).data.verificationPending, true);
  assert.equal((await signed(metaMessage(currentLink.searchParams.get('text'), undefined, now))).status, 200);
  assert.equal((await get()).data.cadence, 'off');
  await tick();
  assert.equal(notices.length, 1);
  assert.equal((await preference()).status, 200);
  assert.equal(row().attempts[0].status, 'delivered');
  assert.equal(row().attemptedThrough.week, '2026-05-31');

  await at(Date.parse('2026-06-15T21:00:00Z'));
  await tick();
  assert.equal(notices.length, 2);
  assert.equal(row().attemptedThrough.week, '2026-06-14');
  assert.equal(row().attempts[0].status, 'delivered');
  const stored = fs.readFileSync(contactsFile, 'utf8');
  for (const privateValue of [recipient, business, numberId, wabaId, currentLink.searchParams.get('text')]) {
    assert.ok(!stored.includes(privateValue));
  }
});

test('the pilot limits settings and enrollment while signed opt-out still revokes an excluded account', async t => {
  const { call, dataDir, restart } = await start(t);
  const issue = (uid, phone) => call('POST', base + '/verify/request', { uid, body: { phone } });
  const sendFromWhatsApp = text => {
    const body = metaMessage(text);
    return call('POST', webhook, { body, signature: sign(body) });
  };
  const weekly = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
  assert.equal((await issue(outside, recipient)).status, 404);
  await restart({ pilotAccounts: `${pilot},${outside}` });
  const issued = await issue(outside, recipient);
  assert.equal(issued.status, 202);
  const code = new URL(issued.data.challenge.url).searchParams.get('text');
  assert.equal((await sendFromWhatsApp(code)).status, 200);
  assert.equal((await call('PUT', base, { uid: outside, body: weekly })).data.cadence, 'weekly');
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'), 'utf8')).contacts;
  assert.deepEqual(saved().map(([uid]) => uid), [outside]);

  await restart({ pilotAccounts: ` ${pilot}, another-pilot ` });
  const allowedConfig = await call('GET', '/api/config', { uid: pilot });
  assert.equal(allowedConfig.data.buddyProgressWhatsApp, true);
  const outsideConfig = await call('GET', '/api/config', { uid: outside });
  assert.equal(outsideConfig.data.signed_in, true);
  assert.equal(outsideConfig.data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', base)).status, 401);
  const denied = [
    await call('GET', base, { uid: outside }),
    await call('PUT', base, { uid: outside, body: weekly }),
    await call('DELETE', base, { uid: outside }),
    await issue(outside, '+12025550113'),
  ];
  for (const response of denied) {
    assert.equal(response.status, 404);
    assert.equal(response.data.code, 'buddy-progress-whatsapp-unavailable');
  }
  assert.equal((await issue(pilot, '+12025550113')).status, 202);
  assert.deepEqual(saved().map(([uid]) => uid), [outside, pilot]);
  assert.deepEqual(await sendFromWhatsApp('SAIR'), { status: 200, data: { ok: true } });
  assert.deepEqual(saved().map(([uid]) => uid), [pilot]);
  assert.equal((await call('GET', base, { uid: pilot })).data.verificationPending, true);
});

test('absent, empty and malformed pilot lists disable WhatsApp scheduling and enrollment', async t => {
  for (const [label, pilotAccounts] of [
    ['absent list', undefined],
    ['empty list', ''],
    ['missing segment', pilot + ','],
    ['invalid ID', pilot + ', also invalid'],
  ]) {
    await t.test(label, async sub => {
      const { call, tick, notices } = await start(sub, { pilotAccounts, clock: Date.parse('2026-06-01T21:00:00Z') });
      const config = await call('GET', '/api/config', { uid: pilot });
      assert.equal(config.data.signed_in, true);
      assert.equal(config.data.buddyProgressWhatsApp, undefined);
      assert.equal((await call('GET', base, { uid: pilot })).status, 404);
      assert.equal((await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } })).status, 404);
      assert.equal(await tick(), false);
      assert.deepEqual(notices, []);
      const challengeQuery = '?' + new URLSearchParams({
        'hub.mode': 'subscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '629832',
      });
      assert.deepEqual(await call('GET', webhook + challengeQuery), { status: 200, data: '629832' });
      const optOut = metaMessage('SAIR');
      assert.deepEqual(await call('POST', webhook, { body: optOut, signature: sign(optOut) }), { status: 200, data: { ok: true } });
    });
  }
});
