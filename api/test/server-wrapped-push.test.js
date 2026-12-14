/* The December push of "Your year in openGym" in a real server (wrapped.js, server.js wrappedTick).
   server.js runs in a child on UTC with its Date.now() driven by test/fake-clock.mjs, and the
   reminder tick shortened to 100 ms, so "Dec 1, 18:05" is a message away. The subscriptions point
   at localhost, which the push agent refuses: the send fails locally and quietly, and the log line
   before it ("wrapped push firing <user> <year>") is what is counted. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort, eventually } from './helpers.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const keys = { p256dh: 'p', auth: 'a' };
const created = new Date().toISOString();
const sub = userId => ({ userId, endpoint: `https://localhost/${userId}`, keys, created });
const workouts = d => [{ id: 'w1', d, start: 1, end: 2, entries: [] }];
// Who is who: one owed, and one for every reason not to send.
const PEOPLE = {
  u_owed: { state: { workouts: workouts('2026-03-04'), lang: 'de' } },
  u_off: { state: { workouts: workouts('2026-03-04'), wrappedNotify: false } },
  u_lastyear: { state: { workouts: workouts('2025-11-04') } },
  u_phone: { state: { workouts: workouts('2026-05-04'), wrapped: { phone: 2026 } } },
  u_disabled: { state: { workouts: workouts('2026-05-04') }, user: { disabled: true } },
  u_nosub: { state: { workouts: workouts('2026-05-04') }, nosub: true },
};
const at = iso => Date.parse(iso);
const wait = ms => new Promise(r => setTimeout(r, ms));
// CI sets FORCE_COLOR, so console.log paints the year: strip the colour codes before counting.
const plain = log => log.replace(/\x1b\[[0-9;]*m/g, '');
const firings = (log, uid) => (plain(log).match(new RegExp(`wrapped push firing ${uid} 2026`, 'g')) || []).length;

function seed() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-wrapped-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  const users = Object.entries(PEOPLE).map(([id, p]) => ({ id, name: id, created, ...(p.user || {}) }));
  const subs = Object.entries(PEOPLE).filter(([, p]) => !p.nosub).map(([id]) => sub(id));
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users, creds: [], subs, invites: [] }));
  for (const [id, p] of Object.entries(PEOPLE)) fs.writeFileSync(path.join(dataDir, `state-${id}.json`), JSON.stringify(p.state));
  return dataDir;
}
async function start(t, dataDir, { brand = '', defaultLang = '', capturePush = false, accessPilotAccounts = '' } = {}) {
  const capture = capturePush ? ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import { createRequire } from 'node:module';
    const webpush = createRequire(process.cwd() + '/package.json')('web-push');
    webpush.sendNotification = async ({ endpoint }, body) => process.send({ endpoint, wrappedPayload: JSON.parse(body) });
  `)] : [];
  const child = spawn(process.execPath, ['--import', './test/fake-clock.mjs', ...capture, 'server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, TZ: 'UTC', PORT: '0', DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', RP_NAME: brand, DEFAULT_LANG: defaultLang, REMINDER_TICK_MS: '100',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', BUDBOOST_APP_ACCESS_PILOT: accessPilotAccounts ? '1' : '0', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: accessPilotAccounts },
  });
  const h = { child, log: '', dispatches: [] };
  child.stdout.on('data', d => h.log += d);
  child.stderr.on('data', d => h.log += d);
  child.on('message', message => { if (message?.wrappedPayload) h.dispatches.push(message); });
  t.after(() => child.kill('SIGKILL'));
  h.port = await boundPort(child, () => h.log);
  h.at = now => new Promise(resolve => {
    const done = m => { if (m && m.now === now) { child.off('message', done); resolve(); } };
    child.on('message', done);
    child.send({ now });
  });
  h.stop = () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL'); });
  return h;
}

const pilot = ['u_owed', 'u_off'];
const outsidePilot = 'u_lastyear';
const subscriptionStartsAt = at('2026-12-01T19:00:00Z');
const wrappedEndpoint = uid => `https://push.example/${uid}`;

async function startAccessComparison(t, { unavailable = false } = {}) {
  const dataDir = seed();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const uid of [...pilot, outsidePilot]) {
    db.subs.find(row => row.userId === uid).endpoint = wrappedEndpoint(uid);
    fs.writeFileSync(path.join(dataDir, `state-${uid}.json`), JSON.stringify({ workouts: workouts('2026-03-04') }));
  }
  fs.writeFileSync(file, JSON.stringify(db));
  const billing = path.join(dataDir, 'billing');
  fs.mkdirSync(billing);
  fs.writeFileSync(path.join(billing, 'buddy-subscriptions-sandbox.json'), unavailable ? '{' : JSON.stringify({ v: 1, events: [], orders: [{
    id: 'subscription-fixture', userId: 'u_off', groupId: null,
    plan: { id: 'essencial', label: 'Essencial', kind: 'individual', credits: 0, amountCents: 1990 },
    payments: [{ id: 'payment-fixture', status: 'paid', startsAt: subscriptionStartsAt, expiresAt: at('2027-01-01T19:00:00Z') }],
  }] }));
  const h = await start(t, dataDir, { capturePush: true, accessPilotAccounts: pilot.join(',') });
  const config = uid => {
    const session = `${uid}:${at('2026-12-02T00:00:00Z')}:0`;
    const sig = crypto.createHmac('sha256', SECRET).update(session).digest('base64url');
    return fetch(`http://127.0.0.1:${h.port}/api/config`, { headers: { Authorization: `Bearer ${session}.${sig}` } });
  };
  const marker = uid => JSON.parse(fs.readFileSync(file, 'utf8')).users.find(user => user.id === uid).wrappedPush;
  const notices = uid => h.dispatches.filter(({ endpoint }) => endpoint === wrappedEndpoint(uid));
  return { ...h, config, marker, notices };
}

test('the wrapped reminder dispatch uses the instance brand and resolves automatic, manual and legacy profile languages', { timeout: 5000 }, async t => {
  const dataDir = seed();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const profiles = {
    u_owed: { lang: 'en', langAuto: true },
    u_off: { lang: 'en', langAuto: false },
    u_lastyear: { lang: 'en' },
  };
  const endpoints = Object.keys(profiles).map(uid => `https://push.example/${uid}`);
  Object.entries(profiles).forEach(([uid, profile], index) => {
    db.subs.find(row => row.userId === uid).endpoint = endpoints[index];
    fs.writeFileSync(path.join(dataDir, `state-${uid}.json`), JSON.stringify({ workouts: workouts('2026-03-04'), ...profile }));
  });
  fs.writeFileSync(file, JSON.stringify(db));
  const h = await start(t, dataDir, { brand: 'Estúdio Águia', defaultLang: 'pt_BR', capturePush: true });
  const dispatched = new Promise(resolve => {
    const payloads = new Map();
    const receive = message => {
      if (!message?.wrappedPayload) return;
      if (!endpoints.includes(message.endpoint)) return;
      payloads.set(message.endpoint, message.wrappedPayload);
      if (payloads.size < endpoints.length) return;
      h.child.off('message', receive);
      resolve(endpoints.map(endpoint => payloads.get(endpoint)));
    };
    h.child.on('message', receive);
  });
  await h.at(at('2026-12-01T18:05:00Z'));
  const payloads = await dispatched;
  assert.deepEqual(payloads.map(payload => payload.title), [
    'Seu 2026 no Estúdio Águia está pronto 🎉',
    'Your 2026 in Estúdio Águia is ready 🎉',
    'Your 2026 in Estúdio Águia is ready 🎉',
  ]);
  assert.ok(payloads.every(payload => payload.tag === 'wrapped'));
  assert.deepEqual(payloads.map(payload => payload.wrappedYear), [2026, 2026, 2026]);
});

test('the wrapped reminder skips Free and can still dispatch when a confirmed cycle begins that evening', async t => {
  const h = await startAccessComparison(t);
  await h.at(at('2026-12-01T18:05:00Z'));
  await eventually(() => h.notices(outsidePilot).length === 1);
  for (const uid of pilot) {
    const config = await h.config(uid);
    assert.equal(config.status, 200);
    assert.equal((await config.json()).appAccess.tier, 'free');
    assert.equal(h.marker(uid), undefined);
    assert.equal(h.notices(uid).length, 0);
  }
  assert.equal(h.marker(outsidePilot), 2026);

  await h.at(subscriptionStartsAt);
  const config = await h.config('u_off');
  assert.equal(config.status, 200);
  assert.equal((await config.json()).appAccess.tier, 'essential');
  await eventually(() => h.notices('u_off').length === 1);
  assert.equal(h.marker('u_off'), 2026);
  assert.equal(h.marker('u_owed'), undefined);
  assert.equal(h.notices('u_owed').length, 0);
  assert.equal(h.notices(outsidePilot).length, 1);
});

test('an unreadable billing diary withholds wrapped notices without claiming the year or stopping non-pilot dispatch', async t => {
  const h = await startAccessComparison(t, { unavailable: true });
  await h.at(at('2026-12-01T18:05:00Z'));
  await eventually(() => h.notices(outsidePilot).length === 1);
  const config = await h.config('u_owed');
  assert.equal(config.status, 503);
  assert.equal((await config.json()).code, 'app-access-unavailable');
  for (const uid of pilot) {
    assert.equal(h.marker(uid), undefined);
    assert.equal(h.notices(uid).length, 0);
  }
  assert.equal(h.marker(outsidePilot), 2026);
});

test('Dec 1 from 18:00: one push per user and year, only to whoever is owed one, and never again', async t => {
  const dataDir = seed();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let h = await start(t, dataDir);

  // The afternoon before: nothing.
  await h.at(at('2026-12-01T17:58:00Z'));
  await wait(600);
  assert.doesNotMatch(h.log, /wrapped push firing/, h.log);

  // 18:05: the one who is owed it gets it, once, however many ticks go by.
  await h.at(at('2026-12-01T18:05:00Z'));
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !firings(h.log, 'u_owed')) await wait(100);
  await wait(800);
  assert.equal(firings(h.log, 'u_owed'), 1, h.log);
  for (const uid of ['u_off', 'u_lastyear', 'u_phone', 'u_disabled', 'u_nosub']) assert.equal(firings(h.log, uid), 0, uid + '\n' + h.log);
  const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  assert.equal(db.users.find(u => u.id === 'u_owed').wrappedPush, 2026, 'the year it went out for is on record');
  assert.equal(db.users.find(u => u.id === 'u_off').wrappedPush, undefined);

  // A restart later that evening sends nothing more.
  await h.stop();
  h = await start(t, dataDir);
  await h.at(at('2026-12-01T21:30:00Z'));
  await wait(800);
  assert.equal(firings(h.log, 'u_owed'), 0, h.log);

  // Switching it back on is not a second push this year either way, and the next day is quiet.
  fs.writeFileSync(path.join(dataDir, 'state-u_off.json'), JSON.stringify({ workouts: workouts('2026-03-04') }));
  await h.at(at('2026-12-02T18:30:00Z'));
  await wait(800);
  assert.doesNotMatch(h.log, /wrapped push firing/, h.log);
  assert.equal(h.child.exitCode, null, h.log);
});

test('switched on again before the evening, the opted-out user is owed one after all', async t => {
  const dataDir = seed();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const h = await start(t, dataDir);
  await h.at(at('2026-12-01T19:00:00Z'));
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !firings(h.log, 'u_owed')) await wait(100);
  assert.equal(firings(h.log, 'u_off'), 0);
  fs.writeFileSync(path.join(dataDir, 'state-u_off.json'), JSON.stringify({ workouts: workouts('2026-03-04'), wrappedNotify: true, _ts: 2 }));
  const d2 = Date.now() + 15000;
  while (Date.now() < d2 && !firings(h.log, 'u_off')) await wait(100);
  await wait(500);
  assert.equal(firings(h.log, 'u_off'), 1, h.log);
  assert.equal(firings(h.log, 'u_owed'), 1, h.log);
});
