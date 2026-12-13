import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuddySummaryActivity } from '../buddy-summary-activity.js';

const DAY = 86_400_000;
const START = Date.parse('2026-12-05T00:00:00Z');
const WEEK = 'weekly-report';
const MONTH = 'monthly-report';
const NEXT = 'next-workout-start';
const people = ['first-fixture', 'second-fixture', 'third-fixture'];

function fixture(db = {}) {
  let at = START;
  const queued = new Set();
  const warnings = [];
  let persisted, failWrite = false;
  const activity = createBuddySummaryActivity({
    database: () => db,
    secret: 'local test fixture',
    now: () => at,
    persist() {
      activity.beforeSave();
      if (failWrite) throw new Error('simulated write failure');
      persisted = JSON.stringify(db);
    },
    onError: () => warnings.push('unavailable'),
    schedule(fn) { queued.add(fn); return fn; },
    cancel: fn => queued.delete(fn),
    idle: () => null,
  });
  return {
    activity, db, queued, warnings,
    snapshot: () => persisted,
    fail: value => { failWrite = value; },
    clock: time => { at = time; },
    flush() {
      for (const fn of [...queued]) {
        queued.delete(fn);
        fn();
      }
    },
  };
}

test('uses complete UTC days, deduplicates overlapping days and keeps a closed date when the person comes back today', () => {
  const f = fixture();
  for (const uid of people) assert.equal(f.activity.record(WEEK, uid), true);
  for (let i = 0; i < 4; i++) assert.equal(f.activity.record(WEEK, people[0]), true);
  f.activity.record(MONTH, people[0]);
  for (const uid of people) f.activity.record(NEXT, uid);
  assert.deepEqual(f.activity.report(), {
    from: START - 30 * DAY, through: START, weeklyReaders: null, monthlyReaders: null, nextWorkoutStarters: null,
  });
  f.clock(START + DAY);
  for (const uid of people) f.activity.record(WEEK, uid);
  f.activity.record(WEEK, 'new-today');
  assert.deepEqual(f.activity.report(), {
    from: START - 29 * DAY, through: START + DAY, weeklyReaders: 3, monthlyReaders: null, nextWorkoutStarters: 3,
  });
  f.clock(START + 2 * DAY);
  assert.equal(f.activity.report().weeklyReaders, 4);
  f.flush();
  const stored = f.snapshot();
  assert.doesNotMatch(stored, /first-fixture|second-fixture|third-fixture|new-today/);
  const ledgers = JSON.parse(stored).buddySummaryActivity.ledgers;
  assert.equal(Object.keys(ledgers[WEEK]).length, 4);
  assert.equal(Object.keys(ledgers[WEEK]).filter(key => Object.hasOwn(ledgers[NEXT], key)).length, 0);
  const restored = fixture(JSON.parse(stored));
  restored.clock(START + 2 * DAY);
  assert.deepEqual(restored.activity.report(), f.activity.report());
});

test('only two dates per account are needed and the oldest complete day ages out of the report and storage', () => {
  const f = fixture();
  for (const uid of people) f.activity.record(NEXT, uid);
  f.clock(START + 30 * DAY);
  assert.equal(f.activity.report().nextWorkoutStarters, 3, 'first included day is inclusive');
  f.clock(START + 31 * DAY);
  assert.equal(f.activity.report().nextWorkoutStarters, null);
  f.flush();
  assert.deepEqual(f.db.buddySummaryActivity.ledgers[NEXT], {});

  for (const day of [31, 32, 33]) {
    f.clock(START + day * DAY);
    f.activity.record(WEEK, people[0]);
  }
  assert.deepEqual(Object.values(f.db.buddySummaryActivity.ledgers[WEEK]), [[START + 33 * DAY, START + 32 * DAY]]);
});

test('removes the account from all categories with the normal account write', () => {
  const f = fixture();
  for (const uid of people) for (const event of [WEEK, MONTH, NEXT]) f.activity.record(event, uid);
  f.clock(START + DAY);
  assert.equal(f.activity.report().monthlyReaders, 3);
  f.activity.removeUser(people[0]);
  assert.deepEqual(f.activity.report(), {
    from: START - 29 * DAY, through: START + DAY, weeklyReaders: null, monthlyReaders: null, nextWorkoutStarters: null,
  });
  for (const ledger of Object.values(f.db.buddySummaryActivity.ledgers)) assert.equal(Object.keys(ledger).length, 2);
});

test('retries a failed batch and does not overwrite an unrecognized format', () => {
  const f = fixture();
  assert.equal(f.activity.record('constructor', people[0]), false);
  assert.equal(f.activity.record(WEEK, null), false);
  f.activity.record(WEEK, people[0]);
  f.fail(true);
  f.flush();
  assert.equal(f.activity.storageFailed(), true);
  assert.equal(f.queued.size, 1);
  f.flush();
  assert.deepEqual(f.warnings, ['unavailable']);
  f.fail(false);
  f.flush();
  assert.equal(f.activity.storageFailed(), false);
  assert.equal(f.queued.size, 0);
  assert.ok(f.snapshot());

  const foreign = { buddySummaryActivity: { v: 7, ledgers: [] } };
  const unusable = fixture(foreign);
  assert.equal(unusable.activity.record(WEEK, people[0]), false);
  assert.equal(unusable.activity.storageFailed(), true);
  assert.equal(unusable.activity.report().weeklyReaders, null);
  assert.deepEqual(foreign, { buddySummaryActivity: { v: 7, ledgers: [] } });
});
