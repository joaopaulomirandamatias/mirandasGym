import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';
import { ORIGIN, softPasskey } from './soft-passkey.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SETTLE = 15 * 60_000;
const INITIAL = Date.parse('2026-12-13T13:00:00Z');
const METRICS = '/api/admin/training-metrics';
const SIGNUP = '/api/register/password';
const PASSWORD = 'violet parcel acorn skyline';

async function server(t, { inviteCodes = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-registration-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const users = [
    { id: 'owner-fixture', name: 'Private Owner Name', owner: true, admin: true },
    { id: 'admin-fixture', name: 'Private Admin Name', admin: true },
    { id: 'member-fixture', name: 'Private Member Name' },
  ];
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const database = path.join(dir, 'db.json');
  fs.writeFileSync(database, JSON.stringify({ users, creds: [], subs: [], invites: inviteCodes.map(code => ({ code })) }));
  const clock = path.join(dir, 'clock');
  const preload = path.join(dir, 'clock.mjs');
  const failFlag = path.join(dir, 'fail-next-db-write');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const now = () => Number(fs.readFileSync(process.env.REGISTRATION_TEST_CLOCK, 'utf8'));
    const RealDate = globalThis.Date;
    globalThis.Date = class Date extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now()])); }
      static now() { return now(); }
    };
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      const failFlag = process.env.REGISTRATION_TEST_FAIL_FLAG;
      if (destination === process.env.REGISTRATION_TEST_DATABASE && fs.existsSync(failFlag)) {
        fs.unlinkSync(failFlag);
        throw Object.assign(new Error('simulated signup write failure'), { code: 'EIO' });
      }
      return rename(source, destination);
    };
  `);
  const at = time => fs.writeFileSync(clock, String(time));
  at(INITIAL);

  let child, port;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    child = spawn(process.execPath, ['--import', preload, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, REGISTRATION_TEST_CLOCK: clock, DATA_DIR: dir, ORIGIN, RP_ID: 'localhost',
        REGISTRATION_TEST_DATABASE: database, REGISTRATION_TEST_FAIL_FLAG: failFlag, PORT: '0', ADMIN_UIDS: '',
        FIRST_USER_ADMIN: '0', PASSWORD_LOGIN: '1', INVITE_ONLY: inviteCodes.length ? '1' : '0', ALLOW_GUEST: '0',
        TRUST_PROXY: '0', OIDC_ISSUER: '', OIDC_CLIENT_ID: '', OIDC_ONLY: '0', BUDDY_ENABLED: '0',
        BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0' },
    });
    let log = '';
    child.stdout.on('data', chunk => log += chunk);
    child.stderr.on('data', chunk => log += chunk);
    port = await boundPort(child, () => log);
  }
  await start();
  const cookie = uid => {
    const claim = `${uid}:${INITIAL + 62 * DAY}:0`;
    return `gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
  };
  async function request(route, { body, user, status = 200, origin = ORIGIN } = {}) {
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    if (user) headers.Cookie = cookie(user);
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${route} ${JSON.stringify(payload)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return payload;
  }

  return {
    at, request,
    failNextWrite() { fs.writeFileSync(failFlag, 'once'); },
    async restart() { await stop(); await start(); },
    async registration(search = '') { return (await request(METRICS + search, { user: users[0].id })).registration; },
  };
}

const totals = (eligible, completed) => ({ eligible, completed });
const registration = (through, total, methods) => ({ from: through - 30 * DAY, through, total, methods });

test('password journeys are typed, exclude ordinary sign-in, and count only UTC hours with time to finish', async t => {
  const h = await server(t);
  await h.request(METRICS, { status: 401 });
  await h.request(METRICS, { user: 'admin-fixture', status: 403 });
  await h.request(METRICS, { user: 'member-fixture', status: 403 });

  assert.equal((await h.request(SIGNUP, { body: { name: 8, password: PASSWORD } })).user.name, '8');
  await h.request(SIGNUP, { body: { name: 'Private Malformed Signup', password: null }, status: 400 });
  await h.request(SIGNUP, { body: { name: 'Private Cross Origin Signup', password: PASSWORD }, origin: 'https://other.test', status: 403 });
  await h.request(SIGNUP, { body: { name: '', password: PASSWORD }, status: 400 });
  await h.request(SIGNUP, { body: { name: 'Private Weak Signup', password: 'short' }, status: 400 });
  await h.request(SIGNUP, { body: { name: '8', password: PASSWORD }, status: 409 });
  await h.request(SIGNUP, { body: { name: 'Private Invalid Email Signup', password: PASSWORD, email: 'no-at-sign' }, status: 400 });
  const profiles = ['Private Signup One', 'Private Signup Two', 'Private Signup Three'];
  for (const name of profiles) {
    assert.equal((await h.request(SIGNUP, { body: { name, password: PASSWORD } })).user.name, name);
  }
  assert.equal((await h.request('/api/login/password', { body: { name: profiles[0], password: PASSWORD } })).user.name, profiles[0]);
  await h.request('/api/login/password', { body: { name: profiles[0], password: 'incorrect fixture password' }, status: 401 });

  const through = INITIAL + HOUR;
  h.at(through);
  await h.request(SIGNUP, { body: { name: 'Private Signup On Boundary', password: PASSWORD } });
  h.at(through + SETTLE - 1);
  assert.deepEqual(await h.registration(), registration(INITIAL, null, null));

  await h.restart();
  h.at(through + SETTLE);
  const mature = await h.registration('?from=1900-01-01&userId=member-fixture');
  assert.deepEqual(mature, registration(through, totals(6, 3), { password: totals(6, 3) }));
  assert.doesNotMatch(JSON.stringify(mature), /Private|member-fixture|violet|Signup/);
  h.at(through + HOUR + SETTLE);
  assert.deepEqual(await h.registration(), registration(through + HOUR, totals(7, 4), { password: totals(7, 4) }));
  h.at(INITIAL + 30 * DAY + SETTLE);
  assert.deepEqual(await h.registration(), registration(INITIAL + 30 * DAY, totals(7, 4), { password: totals(7, 4) }));
  h.at(through + 30 * DAY + HOUR + SETTLE);
  assert.deepEqual(await h.registration(), registration(through + 30 * DAY + HOUR, null, null));
});

test('a failed database commit keeps a signup incomplete and releases its account, passkey and invite', async t => {
  const passwordCode = 'PASS-TEST-ONE';
  const passkeyCode = 'KEY-TEST-TWO';
  const spareCode = 'PASS-TEST-THREE';
  const h = await server(t, { inviteCodes: [passwordCode, passkeyCode, spareCode] });
  const passwordAccount = { name: 'Private Password Rollback', password: PASSWORD };
  h.failNextWrite();
  await h.request(SIGNUP, { body: { ...passwordAccount, code: passwordCode }, status: 500 });
  await h.request('/api/login/password', { body: passwordAccount, status: 401 });

  const key = softPasskey();
  const passkeyName = 'Private Passkey Rollback';
  const options = () => h.request('/api/register/options', { body: { name: passkeyName, code: passkeyCode } });
  const verify = (options, status) => h.request('/api/register/verify', {
    body: { cid: options.cid, credential: key.attestation(options.options.challenge) }, status,
  });
  const rejected = await options();
  h.failNextWrite();
  await verify(rejected, 500);
  const login = await h.request('/api/login/options', { body: {} });
  await h.request('/api/login/verify', {
    body: { cid: login.cid, credential: key.assertion(login.options.challenge) }, status: 404,
  });
  assert.equal((await verify(rejected, 400)).code, 'challenge-expired');

  await h.request(SIGNUP, { body: { name: 'Private Weak Password', password: 'short', code: spareCode }, status: 400 });
  await h.request(SIGNUP, { body: { ...passwordAccount, code: passwordCode } });
  assert.equal((await verify(await options(), 200)).user.name, passkeyName);
  await h.request(SIGNUP, { body: { name: 'Private Final Signup', password: PASSWORD, code: spareCode } });

  const through = INITIAL + HOUR;
  h.at(through + SETTLE);
  await h.restart();
  assert.deepEqual(await h.registration(), registration(through, totals(6, 3), null));
});

test('passkey registration starts per challenge, handles replay and abandonment, and hides small methods', async t => {
  const h = await server(t);
  const options = name => h.request('/api/register/options', { body: { name } });
  const verify = (cid, credential, status = 200) => h.request('/api/register/verify', { body: { cid, credential }, status });
  const wrong = await options('Private Passkey Wrong Challenge');
  const abandoned = await options('Private Passkey Abandoned');
  await options('Private Passkey Never Submitted');
  const rejectedKey = softPasskey();
  await verify(wrong.cid, rejectedKey.attestation('a-different-challenge'), 400);
  assert.equal((await verify(wrong.cid, rejectedKey.attestation(wrong.options.challenge), 400)).code, 'challenge-expired');

  for (let i = 0; i < 3; i++) {
    if (i === 2) h.at(INITIAL + HOUR);
    const key = softPasskey();
    const name = `Private Passkey ${i}`;
    const { cid, options: { challenge } } = await options(name);
    const attestation = key.attestation(challenge);
    assert.equal((await verify(cid, attestation)).user.name, name);
    assert.equal((await verify(cid, attestation, 400)).code, 'challenge-expired');
    const login = await h.request('/api/login/options', { body: {} });
    const credential = key.assertion(login.options.challenge);
    assert.equal((await h.request('/api/login/verify', { body: { cid: login.cid, credential } })).user.name, name);
  }

  const through = INITIAL + HOUR;
  h.at(through + SETTLE);
  await h.restart();
  const rejected = await verify(abandoned.cid, rejectedKey.attestation(abandoned.options.challenge), 400);
  assert.equal(rejected.code, 'challenge-expired');
  assert.deepEqual(await h.registration(), registration(through, null, null), 'two completions stay hidden even out of five eligible starts');
  h.at(through + HOUR + SETTLE);
  assert.deepEqual(await h.registration(), registration(through + HOUR, totals(6, 3), { passkey: totals(6, 3) }));

  await h.request(SIGNUP, { body: { name: 'Private Small Method', password: PASSWORD } });
  h.at(through + 2 * HOUR + SETTLE);
  assert.deepEqual(await h.registration(), registration(through + 2 * HOUR, totals(7, 4), null));
});
