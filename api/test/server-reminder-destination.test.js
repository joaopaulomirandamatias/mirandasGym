import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { boundPort, writeState } from './helpers.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const userId = 'destination-owner';
const ORIGIN = 'http://localhost:8080';
const preferredBrowserId = 'workout-browser';
const DAY = '2026-06-08';

// The server refuses these private test endpoints before opening a socket. The rows it prunes
// show which subscriptions the real reminder tick attempted to send to.
const endpoint = name => `https://10.0.0.1/${name}`;
const sub = (name, deviceId, uid = userId) => ({
  userId: uid, endpoint: endpoint(name), keys: { p256dh: 'p', auth: 'a' }, ...(deviceId ? { deviceId } : {}),
});
const unsubscribed = sub('legacy');
const other = sub('other-browser', 'other-browser');
const chosen = sub('chosen', preferredBrowserId);
const rotated = sub('previous-endpoint', preferredBrowserId);
const otherAccount = sub('other-account', preferredBrowserId, 'another-account');

async function server(t, subs) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-reminder-destination-'));
  const dbPath = path.join(dataDir, 'db.json');
  const users = [userId, 'another-account'].map(id => ({ id, name: id }));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(dbPath, JSON.stringify({ users, creds: [], invites: [], subs }));
  const child = spawn(process.execPath, ['--import', './test/fake-clock.mjs', 'server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN, RP_ID: 'localhost', REMINDER_TICK_MS: '60' },
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => log);
  const db = () => JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  return {
    read: () => db().subs.map(row => row.endpoint),
    recorded: key => db().users.find(user => user.id === userId)[key],
    write: state => writeState(dataDir, userId, state),
    log: () => log,
    async at(iso) {
      const now = Date.parse(iso);
      await new Promise(resolve => {
        const acknowledge = message => {
          if (message.now !== now) return;
          child.off('message', acknowledge);
          resolve();
        };
        child.on('message', acknowledge);
        child.send({ now });
      });
    },
    async unsubscribe(row) {
      const content = `${userId}:${Date.now() + 86_400_000}:0`;
      const signature = crypto.createHmac('sha256', SECRET).update(content).digest('base64url');
      const answer = await fetch(`http://127.0.0.1:${port}/api/push/unsubscribe`, {
        method: 'POST', headers: { Origin: ORIGIN, Cookie: `gymsid=${content}.${signature}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: row.endpoint }),
      });
      assert.equal(answer.status, 200);
    },
  };
}

function due(variant, reminderPolicy) {
  const routine = { id: 'r1', name: 'Push', ex: [] };
  const state = { reminderPolicy, routines: [routine], workouts: [], week: Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, routine.id])) };
  if (variant === 'checkin') return { ...state, checkinReminder: {
    on: true, tz: 'UTC', time: '20:01', items: { weight: { every: 1, since: '2026-06-07' } },
  } };
  if (variant === 'nudge') return { ...state, workouts: [{ id: 'w1', d: '2026-06-07', routineId: 'r1' }],
    reminder: { on: true, time: '08:00', tz: 'UTC', nudge: true } };
  return { ...state, reminder: { on: true, time: '20:01', tz: 'UTC' } };
}

async function until(h, condition) {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) await wait(30);
  assert.ok(condition(), h.log());
}

test('workout, nudge and check-in use only the latest endpoint of the chosen browser', async t => {
  for (const variant of ['workout', 'nudge', 'checkin']) {
    await t.test(variant, async t => {
      const h = await server(t, [rotated, unsubscribed, other, chosen, otherAccount]);
      await h.at(`${DAY}T20:05:00Z`);
      h.write(due(variant, { preferredBrowserId }));
      await until(h, () => !h.read().includes(chosen.endpoint));
      assert.deepEqual(h.read(), [rotated.endpoint, unsubscribed.endpoint, other.endpoint, otherAccount.endpoint]);
    });
  }
});

test('old profiles still reach every subscribed browser of the account', async t => {
  const h = await server(t, [unsubscribed, other, chosen, otherAccount]);
  await h.at(`${DAY}T20:05:00Z`);
  h.write(due('workout'));
  await until(h, () => h.read().length === 1);
  assert.deepEqual(h.read(), [otherAccount.endpoint]);
});

test('each kind uses its own chosen weekdays in the reminder time zone and keeps the browser destination', async t => {
  const kinds = [['workout', 'workoutDays', 'lastReminder'], ['nudge', 'nudgeDays', 'lastNudge'], ['checkin', 'checkinDays', 'lastCheckin']];
  for (const [kind, field, marker] of kinds) {
    await t.test(kind, async t => {
      const h = await server(t, [unsubscribed, other, chosen]);
      const preference = { preferredBrowserId, workoutDays: [1], nudgeDays: [1], checkinDays: [1], [field]: [2] };
      const state = due(kind, preference);
      const configured = kind === 'checkin' ? state.checkinReminder : state.reminder;
      configured.tz = 'America/Belem';
      if (kind !== 'nudge') configured.time = '21:01';
      // Tuesday in UTC is still Monday in the zone that owns the reminder.
      await h.at('2026-06-09T00:05:00Z');
      h.write(state);
      await until(h, () => h.recorded(marker) === '2026-06-08');
      assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, chosen.endpoint]);

      await h.at('2026-06-10T00:05:00Z');
      await until(h, () => !h.read().includes(chosen.endpoint));
      assert.equal(h.recorded(marker), '2026-06-09');
      assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint]);
    });
  }
});

test('the preferred browser respects quiet hours; unsubscribing it does not redirect delivery until the choice is cleared', async t => {
  const h = await server(t, [unsubscribed, other, chosen, otherAccount]);
  await h.at(`${DAY}T20:05:00Z`);
  h.write(due('workout', { preferredBrowserId, quiet: { on: true, from: '19:30', to: '21:00', timeZone: 'UTC' } }));
  await until(h, () => h.recorded('lastReminder') === DAY);
  assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, chosen.endpoint, otherAccount.endpoint]);

  await h.unsubscribe(chosen);
  h.write(due('workout', { preferredBrowserId }));
  await h.at('2026-06-09T20:05:00Z');
  await until(h, () => h.recorded('lastReminder') === '2026-06-09');
  assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, otherAccount.endpoint]);

  h.write(due('workout', { preferredBrowserId: null }));
  await h.at('2026-06-10T20:05:00Z');
  await until(h, () => h.read().length === 1);
  assert.deepEqual(h.read(), [otherAccount.endpoint]);
});
