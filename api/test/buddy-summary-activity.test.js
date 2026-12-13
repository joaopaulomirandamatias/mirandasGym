import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuddySummaryActivity } from '../buddy-summary-activity.js';

const DAY = 86_400_000;
const START = Date.parse('2026-12-05T00:00:00Z');
const WEEK = 'weekly-report';
const MONTH = 'monthly-report';
const NEXT = 'next-workout-start';
const people = ['first-fixture', 'second-fixture', 'third-fixture'];

function fixture(db = {}, options = {}) {
  let at = START;
  const queued = new Set();
  const warnings = [];
  let persisted, failWrite = false;
  const activity = createBuddySummaryActivity({
    ...options,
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
  f.db.buddySummaryActivity.ledgers[WEEK] = null;
  f.activity.removeUser(people[1]);
  assert.equal(Object.keys(f.db.buddySummaryActivity.openings).length, 1);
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

const MIDNIGHT_AFTER_FOLLOW_UP = START + 8 * DAY;
const completed = (at, extra = {}) => ({
  d: new Date(at).toISOString().slice(0, 10), start: at - 1000, end: at,
  entries: [{ sets: [{ done: true }] }], ...extra,
});
const followReport = (at, eligible, returned, partial = false) => {
  const through = Math.floor(at / DAY) * DAY - 7 * DAY;
  return { report: { from: through - 30 * DAY, through, eligible, returned }, partial };
};

test('uses only the first weekly or monthly opening and waits for all seven UTC days to close', async () => {
  const workouts = {
    [people[0]]: [completed(START + DAY, { d: '2026-12-05' })],
    [people[1]]: [completed(START + 8 * DAY - 1)],
    [people[2]]: [completed(START + 2 * DAY, {
      end: null, start: START + 2 * DAY,
      entries: [{ sets: [{ sides: { L: { done: true }, R: { done: false } } }] }],
    })],
  };
  const reads = [];
  const f = fixture({}, { accounts: () => [...people, people[0]], readWorkouts: async uid => {
    reads.push(uid);
    return workouts[uid];
  } });
  for (const uid of people) {
    f.activity.record(WEEK, uid);
    f.activity.record(MONTH, uid);
  }
  f.activity.record(NEXT, 'started-without-report');
  f.clock(START + 4 * DAY);
  for (const uid of people) f.activity.record(MONTH, uid);

  const beforeClose = MIDNIGHT_AFTER_FOLLOW_UP - 1;
  assert.deepEqual(await f.activity.followThrough(beforeClose), followReport(beforeClose, null, null));
  assert.deepEqual(reads, []);
  assert.deepEqual(await f.activity.followThrough(MIDNIGHT_AFTER_FOLLOW_UP), followReport(MIDNIGHT_AFTER_FOLLOW_UP, 3, 3));
  assert.deepEqual(reads, people);
  const afterBoth = START + 13 * DAY;
  assert.deepEqual(await f.activity.followThrough(afterBoth), followReport(afterBoth, 3, 3));
});

test('excludes unworked and out-of-window entries, then sees late sync without a historical cache', async () => {
  const secondDay = START + 2 * DAY;
  const onlyIneligible = [
    completed(START + DAY - 1),
    completed(MIDNIGHT_AFTER_FOLLOW_UP),
    completed(secondDay, { d: '2026-02-30' }),
    completed(secondDay, { end: '2026-12-07T00:00Z' }),
    completed(secondDay, { start: 'invalid' }),
    completed(secondDay, { start: secondDay + 1 }),
    completed(secondDay, { entries: [{ sets: [{ done: true, phase: 'warm_up' }, { done: false }] }] }),
  ];
  let persistedWorkouts = onlyIneligible;
  const f = fixture({}, { accounts: () => [...people, 'only-started'], readWorkouts: async () => persistedWorkouts });
  for (const uid of people) f.activity.record(MONTH, uid);
  f.activity.record(NEXT, 'only-started');
  f.clock(MIDNIGHT_AFTER_FOLLOW_UP);
  f.flush();
  const saved = JSON.stringify(f.db);
  assert.deepEqual(await f.activity.followThrough(), followReport(MIDNIGHT_AFTER_FOLLOW_UP, 3, 0));
  persistedWorkouts = [...onlyIneligible, completed(secondDay)];
  assert.deepEqual(await f.activity.followThrough(), followReport(MIDNIGHT_AFTER_FOLLOW_UP, 3, 3));
  assert.equal(JSON.stringify(f.db), saved);
  assert.equal(f.queued.size, 0);
});

test('suppresses rare outcomes on either side and reports balanced cells', async () => {
  const ids = [...people, 'fourth-fixture', 'fifth-fixture', 'sixth-fixture'];
  const returning = new Set();
  const f = fixture({}, {
    accounts: () => ids,
    readWorkouts: async uid => returning.has(uid) ? [completed(START + DAY)] : [],
  });
  for (const uid of ids) f.activity.record(WEEK, uid);
  f.clock(MIDNIGHT_AFTER_FOLLOW_UP);
  for (const [qty, eligible, returned] of [[0, 6, 0], [1, null, null], [2, null, null], [3, 6, 3], [4, null, null], [5, null, null], [6, 6, 6]]) {
    for (const uid of ids.slice(0, qty)) returning.add(uid);
    assert.deepEqual(await f.activity.followThrough(), followReport(MIDNIGHT_AFTER_FOLLOW_UP, eligible, returned));
  }
});

test('survives restart, preserves legacy ledgers and prunes openings after 38 retained UTC days', async () => {
  const f = fixture();
  for (let offset = -1; offset < 37; offset++) {
    f.clock(START + offset * DAY);
    for (const uid of people) {
      f.activity.record(WEEK, uid);
      f.activity.record(MONTH, uid);
      f.activity.record(WEEK, uid);
    }
  }
  f.clock(START + 37 * DAY);
  f.flush();
  const stored = JSON.parse(f.snapshot());
  const record = stored.buddySummaryActivity;
  const openings = record.openings;
  assert.equal(Object.keys(openings).length, 3);
  assert.ok(Object.values(openings).every(days => days.length === 37 && days.at(-1) === START));
  assert.ok(Object.keys(openings).every(key => !Object.hasOwn(record.ledgers[WEEK], key) && !Object.hasOwn(record.ledgers[MONTH], key)));
  assert.doesNotMatch(f.snapshot(), /first-fixture|second-fixture|third-fixture/);

  const options = { accounts: () => people, readWorkouts: async () => [completed(START + DAY)] };
  const restored = fixture(stored, options);
  restored.clock(START + 37 * DAY);
  assert.deepEqual(await restored.activity.followThrough(), followReport(START + 37 * DAY, 3, 3));
  for (const uid of people) restored.activity.record(MONTH, uid);
  assert.ok(Object.values(openings).every(days => days.length === 38));
  restored.clock(START + 38 * DAY);
  assert.equal(restored.activity.beforeSave(), true);
  assert.ok(Object.values(openings).every(days => days.length === 37 && days.at(-1) === START + DAY));
  assert.deepEqual(await restored.activity.followThrough(), followReport(START + 38 * DAY, 3, 0));

  const legacy = fixture({ buddySummaryActivity: { v: 1, ledgers: record.ledgers } }, {
    accounts: () => people, readWorkouts: async () => assert.fail('observations must not be reconstructed'),
  });
  legacy.clock(START + 38 * DAY);
  assert.equal(legacy.activity.report().weeklyReaders, 3);
  assert.deepEqual(await legacy.activity.followThrough(), followReport(START + 38 * DAY, null, null));
  assert.equal(Object.hasOwn(legacy.db.buddySummaryActivity, 'openings'), false);
});

test('hides both cells on profile read failure, unexpected history or telemetry storage failure', async () => {
  let readFailure = true;
  let reads = 0;
  let wrongShape = false;
  const f = fixture({}, { accounts: () => people, readWorkouts: async uid => {
    reads++;
    if (uid === people[0] && readFailure) throw new Error('profile unavailable');
    return wrongShape ? {} : [completed(START + DAY)];
  } });
  for (const uid of people) f.activity.record(WEEK, uid);
  f.clock(MIDNIGHT_AFTER_FOLLOW_UP);
  const failed = followReport(MIDNIGHT_AFTER_FOLLOW_UP, null, null, true);
  assert.deepEqual(await f.activity.followThrough(), failed);
  readFailure = false;
  wrongShape = true;
  assert.deepEqual(await f.activity.followThrough(), failed);
  wrongShape = false;
  assert.deepEqual(await f.activity.followThrough(), followReport(MIDNIGHT_AFTER_FOLLOW_UP, 3, 3));
  const healthyReads = reads;
  f.fail(true);
  f.flush();
  assert.deepEqual(await f.activity.followThrough(), failed);
  f.fail(false);
  f.flush();
  const openings = f.db.buddySummaryActivity.openings;
  openings[Object.keys(openings)[0]] = [START + 1];
  assert.deepEqual(await f.activity.followThrough(), failed);
  assert.equal(reads, healthyReads);
  f.clock(START + 38 * DAY);
  assert.equal(f.activity.beforeSave(), true);
  assert.deepEqual(openings, {});
});

test('shares only concurrent reads and rechecks accounts and markers after asynchronous deletion', async () => {
  const ids = [...people, 'fourth-fixture', 'fifth-fixture'];
  let activeIds = ids;
  let resume;
  let reads = 0;
  const paused = new Promise(resolve => { resume = resolve; });
  const f = fixture({}, {
    accounts: () => activeIds,
    async readWorkouts(uid) {
      reads++;
      if (uid === ids[0]) await paused;
      if (uid === ids[0] || uid === ids[1]) throw new Error('deleted during read');
      return [completed(START + DAY)];
    },
  });
  for (const uid of ids) f.activity.record(WEEK, uid);
  f.clock(MIDNIGHT_AFTER_FOLLOW_UP);
  const report = f.activity.followThrough();
  assert.equal(f.activity.followThrough(MIDNIGHT_AFTER_FOLLOW_UP + 1000), report);
  assert.equal(reads, 1);
  f.activity.removeUser(ids[0]);
  activeIds = ids.filter(uid => uid !== ids[1]);
  resume();
  assert.deepEqual(await report, followReport(MIDNIGHT_AFTER_FOLLOW_UP, 3, 3));
  assert.equal(Object.keys(f.db.buddySummaryActivity.openings).length, 4);
  const previouslyRead = reads;
  f.activity.removeUser(ids[2]);
  assert.deepEqual(await f.activity.followThrough(), followReport(MIDNIGHT_AFTER_FOLLOW_UP, null, null));
  assert.equal(reads, previouslyRead);
});
