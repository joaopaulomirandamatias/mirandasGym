import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRegistrationMetrics } from '../registration-metrics.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 12, 11);

function setup({ db = {}, at = START, persist = () => {}, onError } = {}) {
  const timers = new Map();
  let next = 0;
  const metrics = createRegistrationMetrics({ database: () => db, now: () => at, persist, onError,
    schedule(callback, ms) { timers.set(++next, { callback, ms }); return next; },
    cancel(id) { timers.delete(id); },
  });
  return { db, timers, metrics, move: ms => { at += ms; }, flush() {
    const [first] = timers;
    assert.ok(first);
    timers.delete(first[0]);
    first[1].callback();
  } };
}

const repeat = (times, op) => { for (let i = 0; i < times; i++) op(); };

test('cohorts use the start hour and close only after every attempt had 15 minutes to complete', () => {
  const { metrics, move } = setup();
  move(HOUR - 3 * MINUTE);
  const handles = Array.from({ length: 3 }, () => metrics.begin('password'));
  move(14 * MINUTE);
  for (const handle of handles) {
    metrics.complete(handle);
    metrics.complete(handle);
  }
  const current = metrics.report();
  assert.equal(current.through, START);
  assert.equal(current.total, null);
  move(4 * MINUTE);
  const closed = metrics.report();
  assert.deepEqual(closed, { from: START + HOUR - 30 * DAY, through: START + HOUR,
    total: { eligible: 3, completed: 3 }, methods: { password: { eligible: 3, completed: 3 } } });
  move(30 * DAY);
  assert.equal(metrics.report().total, null);
  metrics.beforeSave();
  assert.equal(Object.keys(metrics.report().methods || {}).length, 0);
});

test('counts abandoned attempts and omits a breakdown that could expose small outcomes', () => {
  const { metrics, move } = setup();
  const late = metrics.begin('password');
  repeat(3, () => metrics.complete(metrics.begin('password')));
  repeat(3, () => metrics.begin('passkey'));
  const recognized = metrics.begin('oidc');
  metrics.exclude(recognized);
  metrics.complete(recognized);
  move(15 * MINUTE);
  metrics.complete(late);
  move(HOUR);
  const result = metrics.report();
  assert.deepEqual(result.total, { eligible: 7, completed: 3 });
  assert.equal(result.methods, null, 'one incomplete password attempt cannot be inferred from the breakdown');
});

test('an aggregate with a single nonzero rare outcome stays hidden, while a confirmed zero is shown', () => {
  const { metrics, move } = setup();
  repeat(3, () => metrics.begin('passkey'));
  move(HOUR + 15 * MINUTE);
  assert.deepEqual(metrics.report().methods, { passkey: { eligible: 3, completed: 0 } });
  metrics.complete(metrics.begin('passkey'));
  repeat(3, () => metrics.begin('passkey'));
  move(HOUR);
  assert.equal(metrics.report().total, null);
  assert.equal(metrics.report().methods, null);
});

test('a failed profile commit reverses completion and flushing persists only anonymous counters', () => {
  let saved;
  let failure = true;
  let errors = 0;
  const app = setup({ persist() {
    if (failure) throw new Error('EIO');
    saved = JSON.parse(JSON.stringify(app.db));
  }, onError: () => errors++ });
  const { metrics, flush, timers } = app;
  repeat(3, () => {
    const undo = metrics.complete(metrics.begin('password'));
    undo();
    undo();
  });
  assert.deepEqual([...timers.values()].map(timer => timer.ms), [15_000]);
  flush();
  flush();
  assert.equal(errors, 1);
  assert.equal(metrics.storageFailed(), true);
  failure = false;
  flush();
  assert.equal(metrics.storageFailed(), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(saved.registrationMetrics, { v: 1, buckets: { [START]: { password: { eligible: 3, completed: 0 } } } });
  const restarted = setup({ db: saved, at: START + HOUR + 15 * MINUTE });
  assert.deepEqual(restarted.metrics.report().total, { eligible: 3, completed: 0 });
  restarted.move(30 * DAY);
  restarted.metrics.beforeSave();
  assert.deepEqual(saved.registrationMetrics.buckets, {});
});
