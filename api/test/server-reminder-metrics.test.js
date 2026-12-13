import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { boundPort, eventually, writeState } from './helpers.mjs';

const FIRST_DAY = '2026-06-08';
const SECOND_DAY = '2026-06-09';
const CHOSEN = 'chosen-browser';
const members = ['alpha', 'beta', 'gamma'];
const owner = { id: 'owner', name: 'Owner', admin: true, owner: true };
const admin = { id: 'admin', name: 'Admin', admin: true };
const secret = randomBytes(32).toString('hex');
const source = `
  import { createRequire } from 'node:module';
  const webpush = createRequire(process.cwd() + '/package.json')('web-push');
  webpush.sendNotification = async ({ endpoint }, payload) => {
    console.log('push-observed ' + endpoint);
    if (endpoint.endsWith('/gone')) throw Object.assign(new Error('test: gone'), { statusCode: 410 });
    if (endpoint.endsWith('/failed')) throw Object.assign(new Error('test: unavailable'), { statusCode: 503 });
  };
`;

const row = (userId, endpoint, deviceId = endpoint) => ({ userId, endpoint: `https://push.example/${userId}/${endpoint}`,
  deviceId, keys: { p256dh: 'key', auth: 'key' } });
const privateRow = uid => ({ ...row(uid, 'private'), endpoint: `https://10.0.0.2/${uid}` });

function fixture(t, subs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-reminder-metrics-'));
  const dbFile = path.join(dir, 'db.json');
  const metricsFile = path.join(dir, 'sync-metrics.json');
  const users = [owner, admin, ...new Set(subs.map(s => s.userId))].map(value =>
    typeof value === 'string' ? { id: value, name: value } : value);
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(dbFile, JSON.stringify({ users, creds: [], invites: [], subs }));
  const children = new Set();
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'close');
    child.kill('SIGKILL');
    await exited;
  }
  t.after(async () => {
    await Promise.all([...children].map(stop));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    const child = spawn(process.execPath, ['--import', './test/fake-clock.mjs',
      '--import', 'data:text/javascript,' + encodeURIComponent(source), 'server.js'], {
      cwd: new URL('../', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost',
        REMINDER_TICK_MS: '60', ADMIN_UIDS: '', BUDDY_ENABLED: '0' },
    });
    children.add(child);
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const port = await boundPort(child, () => output);
    return {
      stop: () => stop(child),
      delivered: () => output.split('\n').filter(line => line.startsWith('push-observed ')).map(line => line.slice(14)),
      async at(date) {
        const now = Date.parse(date);
        const acknowledgement = once(child, 'message');
        child.send({ now });
        const [message] = await acknowledgement;
        assert.deepEqual(message, { now });
      },
      async report(uid) {
        const claim = `${uid}:${Date.parse('2026-07-01T00:00:00Z')}:0`;
        const signature = createHmac('sha256', secret).update(claim).digest('base64url');
        const response = await fetch(`http://127.0.0.1:${port}/api/admin/training-metrics`, {
          headers: uid ? { Cookie: `gymsid=${claim}.${signature}` } : {},
        });
        return { status: response.status, body: await response.json() };
      },
    };
  }
  return {
    start, metricsFile, write: (uid, state) => writeState(dir, uid, state),
    readDb: () => JSON.parse(fs.readFileSync(dbFile, 'utf8')),
  };
}

function due(kind, reminderPolicy) {
  const routine = { id: 'r1', name: 'Private workout name', ex: [] };
  const base = { routines: [routine], workouts: [], reminderPolicy,
    week: Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, routine.id])) };
  if (kind === 'checkin') return { ...base, checkinReminder: {
    on: true, tz: 'UTC', time: '20:01', items: { weight: { every: 1, since: '2026-06-06' } },
  } };
  if (kind === 'nudge') return { ...base, workouts: [{ id: 'w1', d: '2026-06-07', routineId: 'r1' }],
    reminder: { on: true, time: '08:00', tz: 'UTC', nudge: true } };
  return { ...base, reminder: { on: true, time: '20:01', tz: 'UTC' } };
}

test('owner report counts accepted occurrences, extra sends and valid skipped endpoints across accounts and restart', { timeout: 45_000 }, async t => {
  const f = fixture(t, [
    ...members.flatMap(uid => [row(uid, 'old', CHOSEN), row(uid, 'other'), row(uid, 'gone'), row(uid, 'latest', CHOSEN), privateRow(uid)]),
    row('unaccepted', 'failed'), row('muted', 'ignored'),
  ]);
  let h = await f.start();
  await h.at(`${FIRST_DAY}T20:05:00Z`);
  for (const uid of [...members, 'unaccepted']) f.write(uid, due('workout'));
  f.write('muted', due('workout', { quiet: { on: true, from: '19:30', to: '21:30', timeZone: 'UTC' } }));
  await eventually(() => h.delivered().length === 13 && !f.readDb().subs.some(s => s.endpoint.endsWith('/gone')));
  assert.equal((await h.report(owner.id)).body.reminderReliability.counts, null, 'current UTC hour stays open');
  await h.at(`${FIRST_DAY}T21:05:00Z`);
  let report = await h.report(owner.id);
  assert.deepEqual(report.body.reminderReliability.counts, { unique: 3, duplicates: 6, sameBrowser: 3, prevented: 0 });

  for (const uid of members) f.write(uid, due('workout', { preferredBrowserId: CHOSEN }));
  await h.at(`${SECOND_DAY}T20:05:00Z`);
  await eventually(() => h.delivered().length === 17);
  assert.deepEqual(h.delivered().slice(13), [
    ...members.map(uid => row(uid, 'latest').endpoint), row('unaccepted', 'failed').endpoint,
  ]);
  await h.at(`${SECOND_DAY}T21:05:00Z`);
  report = await h.report(owner.id);
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.reminderReliability, {
    window: { from: Date.parse('2026-05-10T21:00:00Z'), to: Date.parse('2026-06-09T21:00:00Z') },
    counts: { unique: 6, duplicates: 6, sameBrowser: 3, prevented: 6 },
  });
  assert.equal((await h.report()).status, 401);
  assert.equal((await h.report(admin.id)).status, 403);
  assert.doesNotMatch(JSON.stringify(report.body.reminderReliability), /alpha|beta|gamma|endpoint|chosen-browser|push\.example|Private workout/);

  const deadline = performance.now() + 20_000;
  do {
    if (fs.existsSync(f.metricsFile) && fs.readFileSync(f.metricsFile, 'utf8').includes('reminder:prevented')) break;
    await delay(80);
  } while (performance.now() < deadline);
  const stored = fs.readFileSync(f.metricsFile, 'utf8');
  assert.match(stored, /reminder:prevented/);
  assert.doesNotMatch(stored, /alpha|beta|gamma|endpoint|push\.example|Private workout/);
  await h.stop();
  h = await f.start();
  await h.at(`${SECOND_DAY}T21:05:00Z`);
  assert.deepEqual((await h.report(owner.id)).body.reminderReliability, report.body.reminderReliability);
});

test('a nonzero excess from only one account hides the entire reminder row', async t => {
  const f = fixture(t, [...members.map(uid => row(uid, 'one')), row('alpha', 'two')]);
  const h = await f.start();
  await h.at(`${FIRST_DAY}T20:05:00Z`);
  for (const uid of members) f.write(uid, due('workout'));
  await eventually(() => h.delivered().length === 4);
  await h.at(`${FIRST_DAY}T21:05:00Z`);
  assert.equal((await h.report(owner.id)).body.reminderReliability.counts, null);
});

test('revisiting an already handled local date after a restart does not send the same reminder again', async t => {
  for (const kind of ['workout', 'nudge', 'checkin']) {
    await t.test(kind, async t => {
      const f = fixture(t, [row('recipient', 'primary'), row('probe', 'only')]);
      let h = await f.start();
      await h.at(`${FIRST_DAY}T20:05:00Z`);
      f.write('recipient', due(kind));
      await eventually(() => h.delivered().length === 1);
      await h.at(`${SECOND_DAY}T20:05:00Z`);
      await eventually(() => h.delivered().length === 2);
      await h.stop();

      h = await f.start();
      await h.at(`${FIRST_DAY}T20:05:00Z`);
      f.write('probe', due(kind));
      await eventually(() => h.delivered().includes(row('probe', 'only').endpoint));
      assert.deepEqual(h.delivered(), [row('probe', 'only').endpoint]);
    });
  }
});

test('changing time zones and returning to an already handled local date does not resend a workout reminder', async t => {
  const f = fixture(t, [row('traveler', 'primary'), row('probe', 'only')]);
  const h = await f.start();
  await h.at(`${FIRST_DAY}T08:05:00Z`);
  const state = due('workout');
  state.reminder.tz = 'Pacific/Fiji';
  f.write('traveler', state);
  await eventually(() => h.delivered().length === 1);
  assert.equal(f.readDb().users.find(user => user.id === 'traveler').lastReminder, FIRST_DAY);

  state.reminder.tz = 'Etc/GMT+12';
  f.write('traveler', state);
  await eventually(() => h.delivered().length === 2);
  assert.equal(f.readDb().users.find(user => user.id === 'traveler').lastReminder, '2026-06-07');

  state.reminder.tz = 'Pacific/Fiji';
  f.write('traveler', state);
  f.write('probe', state);
  await eventually(() => h.delivered().includes(row('probe', 'only').endpoint));
  assert.deepEqual(h.delivered(), [row('traveler', 'primary').endpoint, row('traveler', 'primary').endpoint, row('probe', 'only').endpoint]);
});
