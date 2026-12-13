import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

const DAY = 86_400_000;
const ORIGIN = 'https://budboost.test';
const ROUTE = '/api/admin/training-metrics';
const iso = at => new Date(at).toISOString().slice(0, 10);

function completedWorkout(at, data = {}) {
  return {
    d: iso(at), start: at - 1800_000, end: at, name: 'Fictional private training name',
    note: 'Fictional private workout note', entries: [{ id: '0025', sets: [{ done: true, w: 39, r: 8 }] }],
    ...data,
  };
}

async function start(t, sparse = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-training-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const now = Date.now();
  const recentMonday = Date.parse(iso(now)) - (6 + new Date(now).getUTCDay()) % 7 * DAY - 7 * DAY;
  const registeredAt = now - 65 * DAY;
  const owner = { id: 'owner-fixture', name: 'Private Owner Name', admin: true, owner: true };
  const admin = { id: 'admin-fixture', name: 'Private Admin Name', admin: true };
  const reader = { id: 'reader-fixture', name: 'Private Reader Name' };
  const participants = (sparse ? ['a', 'b'] : ['a', 'b', 'c', 'd', 'empty', 'unreadable']).map(key => ({
    id: `member-${key}`, name: `Private Participant ${key}`, created: new Date(registeredAt).toISOString(),
  }));
  const newAccount = { id: 'member-incomplete', name: 'Private New Member', created: new Date(now - 2 * DAY).toISOString() };
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [owner, admin, reader, newAccount, ...participants], creds: [], subs: [], invites: [] }));
  const write = (key, workouts) => fs.writeFileSync(path.join(dir, `state-member-${key}.json`), JSON.stringify({
    workouts, bodyweight: [{ d: iso(now), w: 72.5 }], note: 'Fictional private profile note',
  }));
  const mondayNoon = recentMonday + DAY / 2;
  write('a', [completedWorkout(registeredAt + 2 * DAY), completedWorkout(registeredAt + 29 * DAY),
    completedWorkout(mondayNoon), completedWorkout(mondayNoon + 3000)]);
  write('b', [completedWorkout(registeredAt + 6 * DAY), completedWorkout(registeredAt + 34 * DAY),
    completedWorkout(mondayNoon), completedWorkout(mondayNoon + 2 * DAY)]);
  if (!sparse) {
    write('c', [completedWorkout(registeredAt + 3 * DAY), completedWorkout(registeredAt + 36 * DAY),
      completedWorkout(mondayNoon + 6 * DAY)]);
    write('d', [completedWorkout(registeredAt + 9 * DAY), completedWorkout(mondayNoon + 3 * DAY, {
      entries: [{ id: '0025', sets: [{ phase: 'warmup', done: true }] }],
    })]);
    fs.writeFileSync(path.join(dir, 'state-member-unreadable.json'), '{');
  }
  write('incomplete', [completedWorkout(now)]);

  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', FIRST_USER_ADMIN: '0',
      ADMIN_UIDS: '', ADMIN_DATA_VIEW: '0', ALLOW_GUEST: '0', BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '0',
      BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0' },
  });
  let log = '';
  child.stdout.on('data', chunk => log += chunk);
  child.stderr.on('data', chunk => log += chunk);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await boundPort(child, () => log);
  const makeCookie = id => {
    const claim = `${id}:${now + DAY}:0`;
    return `__Host-gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
  };
  const get = async (id, search = '') => {
    const response = await fetch(`http://127.0.0.1:${port}${ROUTE}${search}`, { headers: id ? { Cookie: makeCookie(id) } : {} });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  };
  return { get, now, recentMonday, owner, admin, reader };
}

test('only the owner can read aggregate training activity, with no profile data even after the report was cached', async t => {
  const h = await start(t);
  assert.equal((await h.get()).status, 401);
  assert.equal((await h.get(h.reader.id)).status, 403);
  assert.equal((await h.get(h.admin.id)).status, 403);

  const [fresh, concurrent] = await Promise.all([h.get(h.owner.id), h.get(h.owner.id)]);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.cache, 'no-store');
  assert.deepEqual(concurrent.body, fresh.body);
  assert.deepEqual(Object.keys(fresh.body).sort(), ['activation', 'generatedAt', 'partial', 'recovery', 'registration', 'reminderReliability', 'retention', 'sync', 'weeklyActivity']);
  assert.equal(fresh.body.registration.total, null);
  assert.deepEqual(fresh.body.recovery, { from: fresh.body.sync.from, through: fresh.body.sync.through,
    offline: null, backup: null, serverCopy: null });
  assert.deepEqual(fresh.body.reminderReliability, { window: { from: fresh.body.sync.from, to: fresh.body.sync.through }, counts: null });
  assert.deepEqual(fresh.body.sync.upload, { server: null, device: null, outcomes: null });
  assert.deepEqual(fresh.body.sync.download, fresh.body.sync.upload);
  assert.ok(fresh.body.generatedAt >= h.now);
  assert.equal(fresh.body.partial, true);
  assert.deepEqual(fresh.body.activation, { eligible: 5, completed: 3 });
  assert.deepEqual(fresh.body.retention, { eligible: 3, returned: 2 });
  assert.equal(fresh.body.weeklyActivity.length, 4);
  const latest = fresh.body.weeklyActivity.find(week => week.from === iso(h.recentMonday));
  assert.deepEqual(latest, { from: iso(h.recentMonday), to: iso(h.recentMonday + 6 * DAY), activeAccounts: 3, activeDays: 4 });
  assert.doesNotMatch(JSON.stringify(fresh.body), /member-|Private |Fictional|bodyweight|workouts|0025|72\.5/);
  assert.deepEqual((await h.get(h.owner.id, '?userId=member-a&from=2026-01-01')).body, fresh.body);
  assert.equal((await h.get(h.admin.id)).status, 403);
});

test('suppresses metrics when the eligible group has fewer than three accounts', async t => {
  const h = await start(t, true);
  const report = await h.get(h.owner.id);
  assert.equal(report.status, 200);
  assert.equal(report.body.partial, false);
  assert.equal(report.body.activation, null);
  assert.equal(report.body.retention, null);
  for (const week of report.body.weeklyActivity) {
    assert.equal(week.activeAccounts, null);
    assert.equal(week.activeDays, null);
  }
});
