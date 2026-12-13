import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTrainingMetrics, measureTrainingMetrics } from '../training-metrics.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-16T12:00:00Z');
const done = { done: true, w: 15, r: 8 };
const dated = (d, set = done) => ({ d, entries: [{ sets: [set] }] });
const timed = end => ({ ...dated(new Date(end).toISOString().slice(0, 10)), end });

test('measures completed signup windows and return among activated accounts only', async () => {
  const accounts = [], rows = new Map();
  const add = (id, age, workouts) => {
    const createdAt = NOW - age;
    accounts.push({ id, name: 'private profile', created: new Date(createdAt).toISOString() });
    rows.set(id, typeof workouts === 'function' ? workouts(createdAt) : workouts);
  };
  add('open-boundaries', 35 * DAY, at => [timed(at), timed(at + 28 * DAY)]);
  add('closed-boundaries', 35 * DAY, at => [{ ...timed(at + 7 * DAY - 1), end: 'invalid', start: at + 7 * DAY - 1 }, timed(at + 35 * DAY - 1)]);
  add('late-first', 42 * DAY, at => [timed(at + 7 * DAY), timed(at + 29 * DAY), timed(at - 1),
    { ...timed(at + 2 * DAY), start: at + 3 * DAY }, { ...timed(at + DAY), start: at - 1 },
    { ...dated('2026-11-06', { ...done, phase: 'warmup' }), end: at + DAY }, dated('2026-11-06')]);
  add('late-return', 90 * DAY, at => [timed(at + DAY), timed(at + 35 * DAY)]);
  add('pending-return', 35 * DAY - 1, at => [timed(at + DAY), timed(at + 28 * DAY)]);
  add('ready', 7 * DAY, at => [timed(at + DAY)]);
  add('not-ready', 7 * DAY - 1, at => [timed(at + DAY)]);
  add('older', 90 * DAY + 1, at => [timed(at + DAY), timed(at + 28 * DAY)]);
  add('no-file', 40 * DAY, []);
  add('unreadable', 40 * DAY, new Error('unreadable'));

  const result = await measureTrainingMetrics(accounts, async id => {
    const data = rows.get(id);
    if (data instanceof Error) throw data;
    return data;
  }, NOW);
  assert.equal(result.generatedAt, NOW);
  assert.equal(result.partial, true);
  assert.deepEqual(result.activation, { eligible: 7, completed: 5 });
  assert.deepEqual(result.retention, { eligible: 3, returned: 2 });
  assert.doesNotMatch(JSON.stringify(result), /private profile|open-boundaries|unreadable/);
});

test('uses four closed weeks and counts each account and training day once', async () => {
  const old = '2025-12-01T12:00:00Z';
  const accounts = [{ id: 'a', created: old }, { id: 'b', created: old }, { id: 'c' }, { id: 'd', created: old }];
  const rows = {
    a: [dated('2026-11-16'), dated('2026-11-16'), dated('2026-11-22'), dated('2026-12-13'), dated('2026-12-14')],
    b: [dated('2026-11-22', { done: false, sides: { L: done, R: { ...done, done: false } } }), dated('2026-12-07')],
    c: [dated('2026-11-19', { done: true, min: 20 }), dated('2026-12-08')],
    d: [null, dated('2026-11-15'), dated('2026-11-23', { done: true, phase: ' Warm-Up ' }), dated('2026-12-32')],
  };
  const result = await measureTrainingMetrics(accounts, async id => rows[id], NOW);
  assert.equal(result.partial, false);
  assert.equal(result.activation, null);
  assert.equal(result.retention, null);
  assert.deepEqual(result.weeklyActivity, [
    { from: '2026-11-16', to: '2026-11-22', activeAccounts: 3, activeDays: 4 },
    { from: '2026-11-23', to: '2026-11-29', activeAccounts: null, activeDays: null },
    { from: '2026-11-30', to: '2026-12-06', activeAccounts: null, activeDays: null },
    { from: '2026-12-07', to: '2026-12-13', activeAccounts: 3, activeDays: 3 },
  ]);
});

test('withholds a return rate when fewer than three activated accounts have completed its window', async () => {
  const accounts = [40, 36, 7].map((age, id) => ({ id, created: new Date(NOW - age * DAY).toISOString() }));
  const result = await measureTrainingMetrics(accounts, async id => [timed(Date.parse(accounts[id].created))], NOW);
  assert.deepEqual(result.activation, { eligible: 3, completed: 3 });
  assert.equal(result.retention, null);
  assert.equal(result.partial, false);
});

test('coalesces concurrent reads and retains only one result for five minutes', async () => {
  let time = NOW, scans = 0;
  let resolve;
  const initial = new Promise(r => { resolve = r; });
  const snapshot = createTrainingMetrics({
    accounts: () => [{ id: 'only', created: '2026-10-23T12:00:00Z' }],
    readWorkouts: () => ++scans === 1 ? initial : Promise.resolve([]),
    now: () => time,
  });

  const first = snapshot();
  assert.equal(snapshot(), first);
  assert.equal(scans, 1);
  resolve([]);
  const result = await first;
  time += 5 * 60_000 - 1;
  assert.equal(await snapshot(), result);
  assert.equal(scans, 1);
  time += 1;
  const refreshed = await snapshot();
  assert.equal(refreshed.generatedAt, time);
  assert.equal(scans, 2);
});
