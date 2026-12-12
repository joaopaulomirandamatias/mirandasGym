import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';

const API = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const ORIGIN = 'https://budboost.example.test';
const ENDPOINT = '/api/buddy/progress/email';
const PASSWORD = 'Fixture-Training-6849';
const PILOT = { id: 'email-pilot', name: 'Pilot', email: 'pilot@example.test' };
const OUTSIDE = { id: 'email-outside', name: 'Outside', email: 'outside@example.test' };
const WEEKLY = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
const intercept = `globalThis.fetch = async function(url, options) {
  if (String(url) !== 'https://api.resend.com/emails') throw new Error('Unexpected request from email fixture');
  process.send(JSON.parse(options.body));
  return Response.json({ id: 'edd6d09c-e289-4059-b353-db02f9120129' });
};`;

async function startServer(t, { configured = true, pilotAccounts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-email-'));
  const env = {
    ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.example.test',
    PASSWORD_LOGIN: '1', ALLOW_GUEST: '0', INVITE_ONLY: '',
    BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '1', BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0',
    BUDDY_PROGRESS_EMAIL_FROM: configured ? 'BudBoost <buddy@example.test>' : '',
    RESEND_API_KEY: configured ? 'fixture-transport-credential' : '',
  };
  delete env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS;
  const secret = randomBytes(32).toString('hex');
  if (pilotAccounts !== undefined) {
    env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS = pilotAccounts;
    fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
      users: [PILOT, OUTSIDE], creds: [], subs: [], invites: [],
    }));
  }
  const child = spawn(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(intercept), 'server.js'],
    { cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env },
  );
  let stderr = '';
  const messages = [];
  child.on('message', mail => messages.push(mail));
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await boundPort(child, () => stderr);
  let cookie;
  function fixtureSession(uid = PILOT.id) {
    const payload = uid + ':' + (Date.now() + 3_600_000) + ':0';
    return '__Host-gymsid=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }
  function request(route, { body, method = body ? 'POST' : 'GET', session = true, uid } = {}) {
    const activeCookie = pilotAccounts === undefined ? cookie : fixtureSession(uid);
    return fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
      Origin: ORIGIN,
      ...(session && activeCookie ? { Cookie: activeCookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  if (pilotAccounts === undefined) {
    const registration = await request('/api/register/password', {
      body: { name: 'Buddy Email Fixture', password: PASSWORD, email: 'aluno@example.test' }, session: false,
    });
    assert.equal(registration.status, 200, `Registration failed: ${await registration.text()}`);
    cookie = registration.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
  }
  return { request, messages, message: () => once(child, 'message').then(([mail]) => mail) };
}

test('hooks up authenticated confirmation, explicit opt-in, and revocation when the login address changes', async t => {
  const { request, message } = await startServer(t);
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
  const { request } = await startServer(t, { configured: false });
  assert.equal((await (await request('/api/config')).json()).buddyProgressEmail, undefined);
  assert.equal((await request(ENDPOINT)).status, 404);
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

test('a configured but invalid email pilot list disables the channel for all accounts', async t => {
  for (const [label, value] of [
    ['empty list', ''],
    ['missing segment', PILOT.id + ','],
    ['invalid account ID', PILOT.id + ', outside invalid'],
    ['account ID too long', PILOT.id + ',' + 'a'.repeat(129)],
  ]) {
    await t.test(label, async sub => {
      const { request, messages } = await startServer(sub, { pilotAccounts: value });
      const config = await (await request('/api/config')).json();
      assert.equal(config.signed_in, true);
      assert.equal(config.buddyProgressEmail, undefined);
      assert.equal((await request(ENDPOINT)).status, 404);
      assert.equal((await request(ENDPOINT + '/verify/request', { body: {} })).status, 404);
      assert.deepEqual(messages, []);
    });
  }
});
