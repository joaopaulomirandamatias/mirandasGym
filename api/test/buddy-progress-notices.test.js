import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressNotices } from '../coach/buddy/progress-notices.js';

const DEVICE = 'test-browser';
const OTHER_DEVICE = 'other-browser';
const OFF = { cadence: 'off', deviceId: null, timeZone: null };
const preference = (cadence = 'both', deviceId = DEVICE, timeZone = 'UTC') => ({ cadence, deviceId, timeZone });
const NAVIGATION = 'budboost-buddy-progress-week-2026-05-25';
const trained = day => ({ d: day, id: 'workout', name: 'private note', bodyWeight: 71, start: 10, end: 50 });

function fixture(t, { send, readSummary, allowMonth, onDelivery, onOptOut } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-progress-notices-'));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  const file = path.join(dataDir, 'buddy-progress-notices.json');
  const users = new Map([['ana', { id: 'ana' }], ['bia', { id: 'bia' }]]);
  const profiles = new Map([['ana', { workouts: [trained('2026-05-31')] }]]);
  const subscriptions = new Map([['ana', new Set([DEVICE, OTHER_DEVICE])], ['bia', new Set([OTHER_DEVICE])]]);
  const deliveries = [];
  const errors = [];
  let enabled = true;
  let at = Date.parse('2026-05-31T16:00:00Z');
  let service;
  let reads = 0;
  const snapshot = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const f = {
    file, users, profiles, subscriptions, deliveries, errors, snapshot,
    at: iso => { at = Date.parse(iso); },
    flag: value => { enabled = value; },
    restart: () => { service = createBuddyProgressNotices(dependencies); },
    tick: () => service.tick(),
    remove: uid => service.removeUser(uid),
    reads: () => reads,
    call: async (method = 'GET', { uid = 'ana', body, switchTo } = {}) => {
      const req = { uid, body, switchTo };
      const res = {};
      await service.routes[method + ' /api/buddy/progress/notifications'](req, res);
      return res;
    },
  };
  const dependencies = {
    dataDir,
    now: () => at,
    enabled: () => enabled,
    allowMonth,
    onDelivery,
    onOptOut,
    json: (res, status, body) => { res.status = status; res.body = body; },
    readSession: req => users.get(req.uid),
    readBody: async (req, options) => {
      assert.equal(options.limit, 1024);
      if (req.switchTo) req.uid = req.switchTo;
      return req.body;
    },
    userById: uid => users.get(uid),
    readState: uid => { reads++; return profiles.get(uid); },
    readSummary: readSummary ? uid => readSummary(profiles.get(uid)) : undefined,
    browserTarget: (uid, deviceId) => subscriptions.get(uid)?.has(deviceId) ? deviceId : null,
    sendPush: async (uid, payload, deviceId, ttl) => {
      const delivery = { uid, payload, deviceId, ttl };
      deliveries.push(delivery);
      return send?.(f, delivery);
    },
    onError: area => errors.push(area),
  };
  f.restart();
  return f;
}

const put = (f, body, uid = 'ana') => f.call('PUT', { uid, body });

test('observes one claimed combined push, acceptance only on provider success, and a persisted opt-out', async t => {
  const observed = [];
  let f;
  f = fixture(t, { send: () => true, onDelivery: (uid, event) => {
    assert.equal(f.snapshot().accounts[0].attemptedThrough.week, '2026-05-31');
    observed.push([uid, event]);
  }, onOptOut: uid => {
    assert.equal(f.snapshot().accounts[0].cadence, 'off');
    observed.push([uid, 'off']);
  } });
  await put(f, preference());
  f.at('2026-06-01T18:01:00Z');
  await f.tick();
  f.restart();
  await f.tick();
  await put(f, OFF);
  await put(f, OFF);
  f.remove('ana');
  assert.equal(observed.length, 3);
  const [, attempt] = observed[0];
  assert.equal(attempt.status, 'attempted');
  assert.deepEqual(attempt.periods.map(({ period }) => period), ['week', 'month']);
  assert.deepEqual(observed[1], ['ana', { attemptKey: attempt.attemptKey, status: 'accepted' }]);
  assert.deepEqual(observed[2], ['ana', 'off']);
});

test('default off, owner-only settings, strict body and destination validation', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.call(), { status: 200, body: OFF });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal((await f.call('GET', { uid: null })).status, 401);
  assert.equal((await put(f, preference(), 'bia')).status, 409);
  assert.equal((await put(f, preference('daily'))).status, 400);
  assert.equal((await put(f, preference('weekly', DEVICE, '+03:00'))).status, 400);
  assert.equal((await put(f, preference('weekly', DEVICE, 'Zone/Invalid'))).status, 400);
  assert.equal((await put(f, { ...preference(), userId: 'bia' })).status, 400);
  assert.equal((await f.call('PUT', { body: preference(), switchTo: 'bia' })).status, 401);
  assert.equal(fs.existsSync(f.file), false);
  assert.deepEqual(await put(f, preference('weekly')), { status: 200, body: preference('weekly') });
  assert.deepEqual(await f.call('GET', { uid: 'bia' }), { status: 200, body: OFF });
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  f.flag(false);
  assert.equal((await f.call()).status, 404);
  assert.equal((await put(f, preference())).status, 404);
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
});

test('sends one generic push for coinciding elapsed periods in the chosen time zone', async t => {
  const f = fixture(t, {
    send(h) {
      const [account] = h.snapshot().accounts;
      assert.deepEqual(account.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
    },
  });
  assert.equal((await put(f, preference('both', DEVICE, 'America/Sao_Paulo'))).status, 200);
  f.at('2026-06-01T20:59:59Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);

  f.at('2026-06-01T21:00:00Z');
  await Promise.all([f.tick(), f.tick()]);
  assert.deepEqual(f.deliveries, [{
    uid: 'ana', deviceId: DEVICE, ttl: 300,
    payload: {
      kind: 'buddy-progress', period: 'week', start: '2026-05-25', tag: NAVIGATION,
      title: 'BudBoost', body: 'Seu resumo do Buddy está disponível.',
    },
  }]);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(f.errors, []);
});

test('preserves the monthly preference and sends the week once while the plan restricts the month', async t => {
  let monthly = false;
  const f = fixture(t, { allowMonth: () => monthly });
  await put(f, preference());
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => row.payload.period), ['week']);
  assert.deepEqual(f.snapshot().accounts[0].attemptedThrough, { week: '2026-05-31', month: null });
  assert.deepEqual((await f.call()).body, preference());

  monthly = true;
  f.restart();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => row.payload.period), ['week', 'month']);
  assert.deepEqual(f.snapshot().accounts[0].attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
});

test('rechecks monthly access for each browser before claiming its outgoing periods', async t => {
  let nextMonth = true;
  const f = fixture(t, {
    allowMonth: uid => uid === 'ana' || nextMonth,
    send(_fixture, { uid }) { if (uid === 'ana') nextMonth = false; },
  });
  await put(f, preference());
  f.profiles.set('bia', { workouts: [trained('2026-05-31')] });
  await put(f, preference('monthly', OTHER_DEVICE), 'bia');
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => row.uid), ['ana']);
  assert.equal(f.snapshot().accounts.find(row => row.uid === 'bia').attemptedThrough.month, null);

  nextMonth = true;
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => [row.uid, row.payload.period]), [['ana', 'week'], ['bia', 'month']]);
});

test('recognizes a Saturday-start user week across a calendar month boundary', async t => {
  const f = fixture(t);
  f.at('2026-07-30T12:00:00Z');
  f.profiles.set('ana', { weekStart: 6, workouts: [trained('2026-07-30')] });
  await put(f, preference('weekly'));
  f.at('2026-07-31T18:00:00Z');
  await f.tick();
  assert.equal(f.deliveries.length, 0);
  f.at('2026-08-01T18:00:00Z');
  await f.tick();
  assert.equal(f.deliveries[0].payload.start, '2026-07-25');
});

test('a closed monthly period identifies its leap-month start and ignores the current month', async t => {
  const f = fixture(t);
  f.at('2024-02-28T12:00:00Z');
  f.profiles.set('ana', { workouts: [trained('2024-02-29'), trained('2024-03-01')] });
  await put(f, preference('monthly'));
  f.at('2024-02-29T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  f.at('2024-03-01T18:00:00Z');
  await f.tick();
  assert.equal(f.deliveries[0].payload.period, 'month');
  assert.equal(f.deliveries[0].payload.start, '2024-02-01');
});

test('new opt-ins and newly enabled cadences never send a period already closed', async t => {
  const f = fixture(t);
  await put(f, preference('weekly'));
  f.at('2026-06-01T17:59:00Z');
  await put(f, preference('both'));
  await put(f, preference(), 'bia'); // Device belongs to Ana.
  assert.deepEqual((await f.call('GET', { uid: 'bia' })).body, OFF);
  assert.equal((await put(f, preference('both', OTHER_DEVICE), 'bia')).status, 200);
  f.profiles.set('bia', { workouts: [trained('2026-05-31')] });
  f.at('2026-06-01T18:10:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries.map(({ uid, payload }) => [uid, payload.period]), [['ana', 'week']]);
  assert.deepEqual(f.snapshot().accounts.find(({ uid }) => uid === 'ana').attemptedThrough, { week: '2026-05-31', month: null });
});

test('an expired delivery window never sends, even with a recent valid workout', async t => {
  const f = fixture(t);
  await put(f, preference());
  f.at('2026-06-03T00:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
});

test('skip empty periods and invalid dates, then allow a late workout during the delivery window', async t => {
  const f = fixture(t);
  const profile = { workouts: [trained('2026-05-32'), trained('2026-06-01'), { start: Date.parse('2026-05-31T17:00:00Z') }] };
  f.profiles.set('ana', profile);
  await put(f, preference('weekly'));
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  assert.equal(f.snapshot().accounts[0].attemptedThrough.week, null);
  profile.workouts.push(trained('2026-05-29'));
  f.at('2026-06-02T18:00:00Z');
  await f.tick();
  assert.equal(f.deliveries.length, 1);
});

test('honors pause and quiet hours and limits the provider TTL to upcoming quiet time', async t => {
  const f = fixture(t);
  const policy = {
    pauseUntil: Date.parse('2026-06-01T18:30:00Z'),
    quiet: { on: true, from: '18:00', to: '19:00', timeZone: 'UTC' },
  };
  f.profiles.get('ana').reminderPolicy = policy;
  await put(f, preference('weekly'));
  f.at('2026-06-01T18:20:00Z');
  await f.tick();
  f.at('2026-06-01T18:40:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  policy.quiet = { on: true, from: '19:05', to: '07:00', timeZone: 'UTC' };
  f.at('2026-06-01T19:03:00Z');
  await f.tick();
  assert.equal(f.deliveries[0].ttl, 120);
});

test('lost or reassigned chosen browser never falls back to another destination', async t => {
  const f = fixture(t);
  await put(f, preference('weekly'));
  f.subscriptions.get('ana').delete(DEVICE);
  f.subscriptions.get('bia').add(DEVICE);
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  await put(f, preference('weekly', OTHER_DEVICE));
  await f.tick();
  assert.deepEqual(f.deliveries.map(({ uid, deviceId }) => [uid, deviceId]), [['ana', OTHER_DEVICE]]);
});

test('never retries after a transport timeout, restart or browser change', async t => {
  const f = fixture(t, { send: () => { throw new Error('provider accepted before timing out'); } });
  await put(f, preference());
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(f.errors, ['send']);
  f.restart();
  await put(f, preference('both', OTHER_DEVICE));
  await f.tick();
  await put(f, { cadence: 'off' });
  await put(f, preference());
  await f.tick();
  assert.equal(f.deliveries.length, 1);
});

test('deleted, disabled and opted-out accounts are rechecked before sending the prepared batch', async t => {
  const f = fixture(t, { send: h => {
    h.users.delete('bia');
    h.remove('bia');
    h.users.get('dora').disabled = true;
  } });
  for (const uid of ['bia', 'caio', 'dora']) {
    f.users.set(uid, { id: uid });
    f.subscriptions.set(uid, new Set([DEVICE]));
    f.profiles.set(uid, { workouts: [trained('2026-05-31')] });
  }
  for (const uid of ['ana', 'bia', 'caio', 'dora']) await put(f, preference('weekly'), uid);
  await put(f, { cadence: 'off' }, 'caio');
  f.at('2026-06-01T18:15:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => row.uid), ['ana']);
  assert.equal(f.snapshot().accounts.some(row => row.uid === 'bia'), false);
  assert.deepEqual((await f.call('GET', { uid: 'caio' })).body, OFF);
  f.restart();
  await f.tick();
  assert.deepEqual(f.deliveries.map(row => row.uid), ['ana']);
});

test('uses the small profile summary to avoid reading long histories outside due windows', async t => {
  const f = fixture(t, { readSummary: profile => ({ weekStart: profile?.weekStart }) });
  await put(f, preference());
  f.at('2026-06-01T17:00:00Z');
  await f.tick();
  assert.equal(f.reads(), 0);
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.equal(f.reads(), 2);
  await f.tick();
  assert.equal(f.reads(), 2);
});

test('unreadable persistence never resets delivery history or sends', async t => {
  const f = fixture(t);
  await put(f, preference());
  fs.writeFileSync(f.file, '{');
  f.restart();
  assert.equal((await f.call()).status, 503);
  assert.equal((await put(f, preference('weekly'))).status, 503);
  f.at('2026-06-01T18:00:00Z');
  await f.tick();
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(f.deliveries, []);
});
