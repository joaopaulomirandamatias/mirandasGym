/* The account's own delete (App Store rule 5.1.1(v)): a signed-in profile removes itself with
   the same clean-up the admin's delete runs (removeAccount in server.js), typing its name back
   and proving it is the owner the way the other changes to a way in do (proveOwner): here with
   the current password, the passkey half is in server-passkeys.test.js. A paired phone, which
   can hold no passkey for the server, proves a profile without a password by its pairing. The last admin cannot
   leave an instance others still use. Real server.js in a child, same harness as
   server-admin-delete.test.js. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../password.js';
import { createIntegrations } from '../integrations/index.js';
import { boundPort, eventually } from './helpers.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const mintSession = uid => {
  const payload = `${uid}:${Date.now() + 86400000}:0`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};
const GOOD = 'correct horse battery staple';
let pwHash;
before(async () => { pwHash ??= await hashPassword(GOOD); });
const ADMIN = 'u_adm_1', ADMIN2 = 'u_adm_2', USER = 'u_usr_1';
const as = uid => ({ Cookie: `gymsid=${mintSession(uid)}`, 'Content-Type': 'application/json', Origin: 'http://localhost:8080' });
async function startServer(t, { users: which = ['admin', 'user'], env = {}, fault = '', saveBackup = false } = {}) {
  pwHash ??= await hashPassword(GOOD);
  const pw = { h: pwHash, set: new Date().toISOString() };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-selfdel-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  const all = {
    admin: { id: ADMIN, name: 'Adminna', created: new Date().toISOString(), admin: true, pw },
    admin2: { id: ADMIN2, name: 'Second', created: new Date().toISOString(), admin: true, pw },
    user: { id: USER, name: 'Mallory', created: new Date().toISOString(), invitedBy: 'CODE1', pw },
    // Passkey-only: no password that could prove anything.
    nopw: { id: 'u_nopw', name: 'Keyonly', created: new Date().toISOString() },
  };
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({
    users: which.map(k => all[k]),
    creds: [{ id: 'c-user', userId: USER, publicKey: 'x' }, { id: 'c-admin', userId: ADMIN, publicKey: 'y' }],
    subs: [{ endpoint: 'https://push/user', userId: USER }, { endpoint: 'https://push/admin', userId: ADMIN }],
    invites: [{ code: 'CODE1', usedBy: USER, usedAt: new Date().toISOString() }],
  }));
  if (saveBackup) fs.copyFileSync(path.join(dataDir, 'db.json'), path.join(dataDir, 'db.json.bak'));
  for (const uid of [USER, ADMIN]) fs.writeFileSync(path.join(dataDir, `state-${uid}.json`), JSON.stringify({ unit: 'kg', workouts: [], _rev: 3 }));
  // The Coach's record of each: a plan waiting for a yes, and today's count.
  fs.mkdirSync(path.join(dataDir, 'coach'));
  for (const uid of [USER, ADMIN]) {
    fs.writeFileSync(path.join(dataDir, 'coach', `${uid}.json`), JSON.stringify({
      daily: { date: new Date().toISOString().slice(0, 10), n: 1 }, share: true, history: [],
      pending: { id: 'j1', plan: { routines: [{ name: 'Secret plan' }] } },
    }));
  }
  let child;
  const h = { api: '', log: '', dataDir };
  function exited() {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve([child.exitCode, child.signalCode]);
    return once(child, 'exit');
  }
  async function stop() {
    const done = exited();
    child.kill('SIGKILL');
    await done;
  }
  async function launch(nextFault) {
    const preload = nextFault ? ['--import', './test/account-delete-fault.mjs'] : [];
    child = spawn(process.execPath, [...preload, 'server.js'], {
      cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', PASSWORD_LOGIN: '1', AUDIT_LOG: '1',
        ...env, ACCOUNT_DELETE_TEST_FAULT: nextFault, ACCOUNT_DELETE_TEST_UID: USER },
    });
    child.stdout.on('data', d => h.log += d);
    child.stderr.on('data', d => h.log += d);
    h.port = await boundPort(child, () => h.log);
    h.api = `http://127.0.0.1:${h.port}`;
  }
  t.after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  h.exited = exited;
  h.restart = async (nextFault = '', stopped = () => {}) => {
    await stop();
    stopped();
    await launch(nextFault);
  };
  await launch(fault);
  h.post = async (route, uid, body) => {
    const r = await fetch(`${h.api}${route}`, { method: 'POST', headers: as(uid), body: JSON.stringify(body) });
    return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie') || '' };
  };
  h.del = (uid, body) => h.post('/api/account/delete', uid, body);
  h.me = uid => fetch(`${h.api}/api/me`, { headers: as(uid) });
  h.db = () => JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  h.audit = () => fs.readFileSync(path.join(h.dataDir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  h.stackFrames = () => h.log.split('\n').filter(l => /^\s+at /.test(l)).length;
  return h;
}

const removeOwnAccount = h => h.del(USER, { name: 'Mallory', current: GOOD });
const stateFile = (h, uid) => path.join(h.dataDir, `state-${uid}.json`);
const deletionJournal = h => path.join(h.dataDir, 'account-deletions.json');
const cleanupPending = h => fs.existsSync(deletionJournal(h)) &&
  JSON.parse(fs.readFileSync(deletionJournal(h), 'utf8')).pending.includes(USER);
const waitForCleanup = h => eventually(() => !cleanupPending(h) && !fs.existsSync(stateFile(h, USER)))
  .catch(error => { throw new Error(`Account cleanup did not finish after restart.\n${h.log}`, { cause: error }); });

async function seedSummaryActivity(h) {
  for (const uid of [USER, ADMIN]) {
    assert.equal((await h.post('/api/buddy/summary-activity', uid, { event: 'weekly-report' })).status, 200);
  }
  // The metrics normally flush on a timer. Persist them through an ordinary server write.
  assert.equal((await h.post('/api/admin/user/disable', ADMIN, { id: USER, disabled: false })).status, 200);
  const activity = h.db().buddySummaryActivity;
  assert.equal(Object.keys(activity.ledgers['weekly-report']).length, 2);
  return activity;
}

test('a failed deletion intent keeps the session, files and metrics intact and accepts a later retry', async t => {
  const h = await startServer(t, { fault: 'intent-once' });
  const metrics = await seedSummaryActivity(h);
  const db = h.db();
  const state = fs.readFileSync(stateFile(h, USER), 'utf8');
  const coach = path.join(h.dataDir, 'coach', `${USER}.json`);
  const coachRecord = fs.readFileSync(coach, 'utf8');

  const blocked = await removeOwnAccount(h);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.body.code, 'account-deletion-unavailable');
  assert.equal(blocked.cookie, '');
  assert.equal(cleanupPending(h), false);
  assert.equal((await h.me(USER)).status, 200);
  assert.deepEqual(h.db(), db);
  assert.equal(fs.readFileSync(stateFile(h, USER), 'utf8'), state);
  assert.equal(fs.readFileSync(coach, 'utf8'), coachRecord);
  assert.ok(!h.audit().some(row => row.ev === 'auth.account.delete'));

  // Prove the first request also kept the metrics in memory, where they could be lost on a later save.
  assert.equal((await h.post('/api/admin/user/disable', ADMIN, { id: USER, disabled: false })).status, 200);
  assert.deepEqual(h.db().buddySummaryActivity, metrics);
  const retried = await removeOwnAccount(h);
  assert.deepEqual({ status: retried.status, body: retried.body }, { status: 200, body: { ok: true } });
  assert.match(retried.cookie, /gymsid=;.*Max-Age=0/);
  assert.equal((await h.me(USER)).status, 401);
  assert.equal(cleanupPending(h), false);
  assert.equal(Object.keys(h.db().buddySummaryActivity.ledgers['weekly-report']).length, 1);
});

test('a committed deletion survives an outdated backup and primary corruption while other accounts stay usable', async t => {
  const h = await startServer(t, { fault: 'backup-and-state', saveBackup: true });
  const metrics = await seedSummaryActivity(h);
  const backup = path.join(h.dataDir, 'db.json.bak');
  const previousBackup = fs.readFileSync(backup, 'utf8');
  const otherState = fs.readFileSync(stateFile(h, ADMIN), 'utf8');

  const deleted = await removeOwnAccount(h);
  assert.equal(deleted.status, 202);
  assert.deepEqual(deleted.body, { ok: true, cleanupPending: true });
  assert.match(deleted.cookie, /gymsid=;.*Max-Age=0/);
  assert.equal((await h.me(USER)).status, 401);
  assert.deepEqual(JSON.parse(fs.readFileSync(deletionJournal(h), 'utf8')), { pending: [USER] });
  assert.equal(fs.statSync(deletionJournal(h)).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(backup, 'utf8'), previousBackup);
  assert.ok(JSON.parse(previousBackup).users.some(user => user.id === USER));
  assert.ok(fs.existsSync(stateFile(h, USER)), 'the intentionally failed cleanup still needs to run');

  await h.restart('state', () => fs.writeFileSync(path.join(h.dataDir, 'db.json'), '{interrupted'));
  assert.match(h.log, /using db\.json\.bak/);
  assert.equal((await h.me(USER)).status, 401);
  assert.equal((await h.me(ADMIN)).status, 200);
  assert.equal((await h.post('/api/login/password', USER, { name: 'Mallory', password: GOOD })).status, 401);
  assert.equal((await h.post('/api/login/password', ADMIN, { name: 'Adminna', password: GOOD })).status, 200);
  assert.equal(fs.readFileSync(stateFile(h, ADMIN), 'utf8'), otherState);
  assert.equal(cleanupPending(h), true);
  assert.ok(fs.existsSync(stateFile(h, USER)));

  await h.restart();
  await waitForCleanup(h);
  assert.equal((await h.me(USER)).status, 401);
  assert.equal((await h.me(ADMIN)).status, 200);
  assert.deepEqual(h.db().users.map(user => user.id), [ADMIN]);
  assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf8')).users.map(user => user.id), [ADMIN]);
  assert.equal(fs.readFileSync(stateFile(h, ADMIN), 'utf8'), otherState);
  const otherMetric = crypto.createHmac('sha256', SECRET).update('budboost-summary-activity:v1\0weekly-report\0').update(ADMIN).digest('base64url');
  assert.deepEqual(h.db().buddySummaryActivity.ledgers['weekly-report'], { [otherMetric]: metrics.ledgers['weekly-report'][otherMetric] });
});

test('a hard stop after the deletion intent and before cleanup still revokes the account after restart', async t => {
  const h = await startServer(t, { fault: 'crash-after-intent' });
  const oldDb = fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8');
  const oldState = fs.readFileSync(stateFile(h, USER), 'utf8');
  const coach = path.join(h.dataDir, 'coach', `${USER}.json`);
  await assert.rejects(removeOwnAccount(h), TypeError);
  assert.deepEqual(await h.exited(), [null, 'SIGKILL']);
  assert.deepEqual(JSON.parse(fs.readFileSync(deletionJournal(h), 'utf8')), { pending: [USER] });
  assert.equal(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'), oldDb);
  assert.equal(fs.readFileSync(stateFile(h, USER), 'utf8'), oldState);
  assert.ok(fs.existsSync(coach));

  await h.restart();
  assert.equal((await h.me(USER)).status, 401);
  assert.equal((await h.me(ADMIN)).status, 200);
  await waitForCleanup(h);
  assert.equal(fs.existsSync(coach), false);
});

test('administrator deletion commits and revokes the target even when the main account database cannot be written', async t => {
  const h = await startServer(t, { fault: 'db' });
  const deleted = await h.post('/api/admin/user/delete', ADMIN, { id: USER });
  assert.equal(deleted.status, 202);
  assert.deepEqual(deleted.body, { ok: true, id: USER, cleanupPending: true });
  assert.equal(deleted.cookie, '');
  assert.equal((await h.me(ADMIN)).status, 200);
  assert.equal((await h.me(USER)).status, 401);
  assert.ok(h.db().users.some(user => user.id === USER));
  assert.equal(cleanupPending(h), true);

  await h.restart();
  assert.equal((await h.me(USER)).status, 401);
  assert.equal((await h.me(ADMIN)).status, 200);
  await waitForCleanup(h);
  assert.deepEqual(h.db().users.map(user => user.id), [ADMIN]);
});

test('integration cleanup retries the credential and outbox writes in the same process', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-del-integrations-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const hub = createIntegrations({ dataDir, secret: SECRET, env: { INTEGRATIONS: 'webhook' },
    transport: () => assert.fail('Account cleanup must not send a delivery') });
  const outbox = hub._outbox();
  for (const uid of [USER, ADMIN]) {
    const { connection } = hub.connect(uid, 'webhook', { url: 'https://hooks.example.com/fixture' });
    assert.equal(outbox.enqueue({ id: `job-${uid}`, key: `webhook:${uid}:${connection.id}:fixture`, uid,
      conn: connection.id, provider: 'webhook', ev: 'workout.finished', payload: {} }), 'queued');
  }

  const credential = path.join(dataDir, 'integrations', `u-${USER}.json`);
  const otherCredential = path.join(dataDir, 'integrations', `u-${ADMIN}.json`);
  const queue = path.join(dataDir, 'integrations', 'outbox.json');
  const originalQueue = fs.readFileSync(queue, 'utf8');
  const unlink = fs.unlinkSync;
  const rename = fs.renameSync;
  let credentialAttempts = 0;
  let queueAttempts = 0;
  const diskError = () => Object.assign(new Error('Fixture simulated I/O failure'), { code: 'EIO' });
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === credential && ++credentialAttempts === 1) throw diskError();
    unlink(file);
  });
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === queue && ++queueAttempts === 1) throw diskError();
    rename(source, target);
  });
  t.mock.method(console, 'error', () => {});

  assert.equal(hub.removeUser(USER), false);
  assert.deepEqual([credentialAttempts, queueAttempts], [1, 1]);
  assert.ok(fs.existsSync(credential));
  assert.equal(fs.readFileSync(queue, 'utf8'), originalQueue);
  assert.deepEqual(outbox.snapshot().jobs.map(job => job.uid), [ADMIN]);

  assert.equal(hub.removeUser(USER), undefined);
  assert.deepEqual([credentialAttempts, queueAttempts], [2, 2]);
  assert.equal(fs.existsSync(credential), false);
  assert.ok(fs.existsSync(otherCredential));
  assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')).jobs.map(job => job.uid), [ADMIN]);
});

test('removes the account and everything attached to it, and ends the session', async t => {
  const h = await startServer(t);
  const res = await h.del(USER, { name: 'Mallory', current: GOOD });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.match(res.cookie, /gymsid=;.*Max-Age=0/, 'the session cookie is cleared');

  const db = h.db();
  assert.deepEqual(db.users.map(u => u.id), [ADMIN], 'the user is gone');
  assert.deepEqual(db.creds.map(c => c.userId), [ADMIN], 'their passkeys are gone');
  assert.deepEqual(db.subs.map(s => s.userId), [ADMIN], 'their push subscriptions are gone');
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${USER}.json`)), false, 'their history is gone');
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${ADMIN}.json`)), true, 'nobody else’s is touched');
  assert.equal(fs.existsSync(path.join(h.dataDir, 'coach', `${USER}.json`)), false, 'their Coach record is gone');
  assert.equal(fs.existsSync(path.join(h.dataDir, 'coach', `${ADMIN}.json`)), true);
  assert.equal(db.invites[0].usedBy, USER, 'the code they joined with stays burned');

  const me = await fetch(`${h.api}/api/me`, { headers: as(USER) });
  assert.equal(me.status, 401, 'a cookie for a deleted account is worthless');
  const ev = h.audit().find(r => r.ev === 'auth.account.delete');
  assert.ok(ev, 'audited');
  assert.equal(ev.uid, USER);
  assert.equal(ev.name, 'Mallory', 'by name, since the id stops meaning anything');
  assert.equal(h.stackFrames(), 0, `no stack traces:\n${h.log}`);
});

test('needs the account name typed back', async t => {
  const h = await startServer(t);
  // Checked before the proof: a wrong name costs no password check, even with the right one.
  for (const body of [{}, { name: '' }, { name: 'mallory', current: GOOD }, { name: 'Adminna', current: GOOD }, { name: 42 }]) {
    const res = await h.del(USER, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, 'confirm-name');
  }
  assert.equal(h.db().users.length, 2, 'nothing was removed');
  // Spaces around it are a keyboard's, not a different name.
  assert.equal((await h.del(USER, { name: ' Mallory ', current: GOOD })).status, 200);
});

test('needs a session, and a request from another origin is refused', async t => {
  const h = await startServer(t);
  const anon = await fetch(`${h.api}/api/account/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080' }, body: JSON.stringify({ name: 'Mallory' }) });
  assert.equal(anon.status, 401);
  const cross = await fetch(`${h.api}/api/account/delete`, { method: 'POST', headers: { ...as(USER), Origin: 'https://evil.example' }, body: JSON.stringify({ name: 'Mallory' }) });
  assert.equal(cross.status, 403);
  assert.equal(h.db().users.length, 2);
});

test('the last admin cannot leave while other profiles remain, proof or not', async t => {
  const h = await startServer(t);
  assert.equal((await h.del(ADMIN, { name: 'Adminna' })).body.code, 'last-admin', 'refused before any proof is asked');
  const res = await h.del(ADMIN, { name: 'Adminna', current: GOOD });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'last-admin');
  assert.equal(h.db().users.length, 2, 'nothing was removed');
});

test('the delete sheet learns of the last-admin refusal before it asks for any proof', async t => {
  const h = await startServer(t, { users: ['admin', 'user', 'admin2'] });
  const info = async uid => (await fetch(`${h.api}/api/account/passkeys`, { headers: as(uid) })).json();
  assert.equal((await info(ADMIN)).deleteBlocked, undefined, 'another admin remains: nothing blocks');
  assert.equal((await info(USER)).deleteBlocked, undefined, 'a plain profile is never blocked');
  assert.equal((await h.del(ADMIN2, { name: h.db().users.find(u => u.id === ADMIN2).name, current: GOOD })).status, 200);
  assert.equal((await info(ADMIN)).deleteBlocked, 'last-admin', 'now the only admin, with a profile left');
  assert.equal((await info(USER)).deleteBlocked, undefined);
});

test('alone on the instance the last admin is not blocked', async t => {
  const h = await startServer(t, { users: ['admin'] });
  const r = await (await fetch(`${h.api}/api/account/passkeys`, { headers: as(ADMIN) })).json();
  assert.equal(r.deleteBlocked, undefined);
});

test('an admin can leave while another admin remains', async t => {
  const h = await startServer(t, { users: ['admin', 'admin2', 'user'] });
  assert.equal((await h.del(ADMIN, { name: 'Adminna', current: GOOD })).status, 200);
  assert.deepEqual(h.db().users.map(u => u.id).sort(), [ADMIN2, USER].sort());
});

test('the only profile on the instance can delete itself, admin or not', async t => {
  const h = await startServer(t, { users: ['admin'] });
  assert.equal((await h.del(ADMIN, { name: 'Adminna', current: GOOD })).status, 200);
  assert.deepEqual(h.db().users, []);
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${ADMIN}.json`)), false);
});

test('a paired phone: the pairing is the proof without a password, the password with one', async t => {
  const h = await startServer(t, { users: ['admin', 'user', 'nopw'] });
  const phone = (uid, body) => fetch(`${h.api}/api/account/delete`, {
    method: 'POST', headers: { Authorization: `Bearer ${mintSession(uid)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(async r => ({ status: r.status, body: await r.json() }));

  // A profile with a password sends it from the phone like from anywhere else.
  const without = await phone(USER, { name: 'Mallory' });
  assert.equal(without.status, 403);
  assert.equal(without.body.code, 'current-required');
  assert.equal((await phone(USER, { name: 'Mallory', current: 'not the password at all' })).body.code, 'current-wrong');
  assert.equal(h.db().users.length, 3, 'nothing was removed');
  // The name and the last admin still come first.
  assert.equal((await phone('u_nopw', { name: 'keyonly' })).body.code, 'confirm-name');

  // Passkey-only: the phone cannot hold a passkey for the server, so the pairing proves it.
  const keyOnly = await phone('u_nopw', { name: 'Keyonly' });
  assert.equal(keyOnly.status, 200);
  assert.deepEqual(h.db().users.map(u => u.id).sort(), [ADMIN, USER].sort());
  assert.equal(h.audit().find(r => r.ev === 'auth.account.delete')?.msg, 'device');

  assert.equal((await phone(USER, { name: 'Mallory', current: GOOD })).status, 200);
  assert.deepEqual(h.db().users.map(u => u.id), [ADMIN]);
});

test('a browser never gets the phone’s pass: no proof, no delete', async t => {
  const h = await startServer(t, { users: ['admin', 'nopw'] });
  const res = await h.del('u_nopw', { name: 'Keyonly' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'passkey-required');
  assert.equal(h.db().users.length, 2);
});

test('a browser cookie replayed as a Bearer is still a cookie: no device pass', async t => {
  const h = await startServer(t, { users: ['admin', 'nopw'] });
  // A cookie as the server mints it for a browser: the fourth field says `c`.
  const payload = `u_nopw:${Date.now() + 86400000}:0:c`;
  const cookie = payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  const r = await fetch(`${h.api}/api/account/delete`, {
    method: 'POST', headers: { Authorization: `Bearer ${cookie}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Keyonly' })
  });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'passkey-required');
  assert.equal(h.db().users.length, 2, 'nothing was removed');
  // A token the pairing made (`b`) still carries the device pass.
  const pb = `u_nopw:${Date.now() + 86400000}:0:b`;
  const paired = pb + '.' + crypto.createHmac('sha256', SECRET).update(pb).digest('base64url');
  const ok = await fetch(`${h.api}/api/account/delete`, {
    method: 'POST', headers: { Authorization: `Bearer ${paired}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Keyonly' })
  });
  assert.equal(ok.status, 200);
});

test('needs proof that the owner is here: missing or wrong, nothing is removed', async t => {
  const h = await startServer(t, { users: ['admin', 'user', 'nopw'] });
  const none = await h.del(USER, { name: 'Mallory' });
  assert.equal(none.status, 403);
  assert.equal(none.body.code, 'current-required');
  const wrong = await h.del(USER, { name: 'Mallory', current: 'not the password at all' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'current-wrong');
  // No password, so only a passkey can say it is them; an assertion that does not verify is no proof.
  const keyOnly = await h.del('u_nopw', { name: 'Keyonly', current: GOOD });
  assert.equal(keyOnly.status, 403);
  assert.equal(keyOnly.body.code, 'passkey-required');
  const bogus = await h.del('u_nopw', { name: 'Keyonly', cid: 'nope', credential: { id: 'x', response: {} } });
  assert.equal(bogus.status, 403);
  assert.equal(bogus.body.code, 'passkey');

  assert.equal(h.db().users.length, 3, 'nothing was removed');
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${USER}.json`)), true);
  const fails = h.audit().filter(r => r.ev === 'auth.proof.fail');
  assert.ok(fails.length >= 2 && fails.every(r => r.act === 'account-delete'), 'logged as a refused proof for the delete');
  assert.ok(!h.audit().some(r => r.ev === 'auth.account.delete'));
});

test('with password sign-in off, a password proves nothing', async t => {
  const h = await startServer(t, { env: { PASSWORD_LOGIN: '' } });
  const res = await h.del(USER, { name: 'Mallory', current: GOOD });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'passkey-required');
  assert.equal(h.db().users.length, 2);
});

/* A request whose body is still on the wire: the first bytes are sent, `between` runs (the
   account is deleted in it), then the rest follows. Each route read the session before it read
   the body, so what came after the delete was a signed-out request writing for a gone profile. */
function slowRequest(h, method, route, headers, payload, between) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const req = http.request(h.api + route, { method, headers: { ...headers, 'Content-Length': data.length } }, res => {
      let text = '';
      res.on('data', d => text += d);
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.write(data.subarray(0, 8));
    new Promise(r => setTimeout(r, 100)).then(between).then(() => req.end(data.subarray(8)), reject);
  });
}

test('a sync push still uploading when the account is deleted does not bring the history back', async t => {
  const h = await startServer(t);
  const state = { unit: 'kg', workouts: [{ id: 'w1', d: '2026-01-01', name: 'Push', entries: [] }], routines: [] };
  const push = await slowRequest(h, 'PUT', '/api/data', as(USER), { state },
    () => h.del(USER, { name: 'Mallory', current: GOOD }).then(r => assert.equal(r.status, 200)));
  assert.equal(push.status, 401, 'the profile is gone, so the push is not signed in');
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${USER}.json`)), false, 'their history stays deleted');
});

test('a watch posting its events while the account is deleted does not recreate the mailbox', async t => {
  const h = await startServer(t);
  const call = (method, route, headers, body) => fetch(h.api + route, { method, headers, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const { body: { code } } = await call('POST', '/api/watch/pair', as(USER), {});
  const { body: { token } } = await call('POST', '/api/watch/redeem', { 'Content-Type': 'application/json' }, { code, name: 'Watch' });
  const events = [{ id: 'z-1', type: 'finish', wid: 'w-1', at: 1 }];
  const post = await slowRequest(h, 'POST', '/api/watch/box', { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, { events },
    () => h.del(USER, { name: 'Mallory', current: GOOD }).then(r => assert.equal(r.status, 200)));
  assert.equal(post.status, 401, 'the link went with the account');
  assert.equal(fs.existsSync(path.join(h.dataDir, `watch-${USER}.json`)), false, 'no mailbox for a gone profile');
});
