import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dailyWorkoutUsage, workoutDateConflicts, workoutQuotaConflicts } from '../coach/core/workout-access.js';
import { canonicalWorkoutExerciseId } from '../coach/core/exercise-id-aliases.js';
import { EXALIAS, EXDB } from '../../frontend/src/lib/exercises-data.js';
import { hasCompletedWork, isWarmupRow } from '../../frontend/src/lib/workout-model.js';

const DATE = '2026-12-12';
const OTHER_DATE = '2026-12-13';
const indexed = new Set(EXDB.map(entry => entry.id));
const canonicalId = id => Object.hasOwn(EXALIAS, id) && indexed.has(EXALIAS[id]) ? EXALIAS[id] : id;
const conflicts = (before, after) => workoutQuotaConflicts(before, after, { canonicalId });
const badDates = (before, after) => workoutDateConflicts(before, after, { canonicalId });
const saved = (d, ...ids) => ({ d, entries: ids.map(id => ({ id, sets: [{ done: true }] })) });
const identified = (id, d, ...ids) => ({ ...saved(d, ...ids), id });
const first = saved(DATE, 'own-a', 'own-b');
const overDay = (date, ...addedExerciseIds) => [{ date, count: 3, limit: 2, addedExerciseIds }];

test('counts distinct exercises across workouts sharing a recorded calendar date', () => {
  assert.deepEqual(conflicts([first], [first, saved(DATE, 'own-a', 'own-c')]), overDay(DATE, 'own-c'));
  assert.deepEqual(conflicts([first], [first, saved(DATE, 'own-a')]), []);
  assert.deepEqual(conflicts([first], [first, saved(OTHER_DATE, 'own-c', 'own-d')]), []);
});

test('uses actual catalogue aliases to avoid charging another slot for the same exercise', () => {
  const alias = Object.keys(EXALIAS).find(id => canonicalId(id) !== id);
  const before = [saved(DATE, alias, 'own-a')];
  assert.deepEqual(conflicts(before, [...before, saved(DATE, canonicalId(alias))]), []);
  assert.deepEqual(conflicts(before, [...before, saved(DATE, canonicalId(alias), 'own-b')]), overDay(DATE, 'own-b'));
});

test('the API build resolves the same catalogue aliases as the clients', () => {
  for (const id of Object.keys(EXALIAS)) {
    assert.equal(canonicalWorkoutExerciseId(id), canonicalId(id), id);
  }
  assert.equal(canonicalWorkoutExerciseId('custom-exercise'), 'custom-exercise');
  assert.equal(canonicalWorkoutExerciseId('__proto__'), '__proto__');
});

test('counts trainer numeric IDs and their text forms on the same canonical exercise', () => {
  const alias = Object.keys(EXALIAS).find(id => String(Number(id)) === id && canonicalId(id) !== id);
  assert.ok(alias);
  const before = [saved(DATE, Number(alias), 'own-a')];
  assert.deepEqual(conflicts(before, [...before, saved(DATE, alias, canonicalId(alias))]), []);
  assert.deepEqual(conflicts(before, [...before, saved(DATE, 12345)]), overDay(DATE, '12345'));
  assert.deepEqual(conflicts([first], [first, saved(DATE, Number(alias))]), overDay(DATE, canonicalId(alias)));
  const ownNumeric = [saved(DATE, 12345, 'own-a')];
  assert.deepEqual(conflicts(ownNumeric, [...ownNumeric, saved(DATE, '12345')]), []);
});

test('tracks the same sets as the frontend, including a completed side and excluding warm-ups', () => {
  const done = { w: 10, r: 10, done: true };
  const pending = { w: 10, r: 10, done: false };
  const sets = [
    undefined, null, { done: 1 }, done, pending,
    { done: true, warmup: true }, { done: true, phase: 'warm_up' }, { done: true, phase: ' Warm-Up ' },
    { done: true, phase: 'work', warmup: true }, { done: true, phase: 0, warmup: true },
    { done: false, sides: { L: done, R: pending } }, { done: true, sides: { L: pending, R: pending } },
    { done: true, sides: { L: pending } }, { done: true, warmup: true, sides: { L: done, R: pending } },
    { done: true, min: 35 }, { done: true, sec: 75 }
  ];
  for (const set of sets) {
    const after = [first, { d: DATE, entries: [{ id: 'own-c', sets: [set] }] }];
    const expected = !isWarmupRow(set) && hasCompletedWork(set) ? overDay(DATE, 'own-c') : [];
    assert.deepEqual(conflicts([first], after), expected, JSON.stringify(set));
    assert.deepEqual(dailyWorkoutUsage(after, DATE, { canonicalId }),
      { date: DATE, used: expected.length ? 3 : 2, limit: 2, remaining: 0 }, JSON.stringify(set));
  }
});

test('reports used and available exercises for a valid date and accepts a custom limit', () => {
  const after = [first, saved(OTHER_DATE, 'own-c'), saved('2026-02-30', 'legacy')];
  assert.deepEqual(dailyWorkoutUsage(after, OTHER_DATE, { canonicalId, limit: 3 }), { date: OTHER_DATE, used: 1, limit: 3, remaining: 2 });
  assert.deepEqual(dailyWorkoutUsage(undefined, DATE, { canonicalId }), { date: DATE, used: 0, limit: 2, remaining: 2 });
  assert.equal(dailyWorkoutUsage(after, '2026-02-30', { canonicalId }), null);
  assert.throws(() => dailyWorkoutUsage(after, DATE, { canonicalId, limit: -1 }), { name: 'TypeError' });
});

test('keeps past days over the limit writable unless they gain a new exercise', () => {
  const before = [saved(DATE, 'own-a', 'own-b', 'own-c')];
  assert.deepEqual(conflicts(before, [saved(DATE, 'own-b', 'own-a', 'own-c'), saved(DATE, 'own-a')]), []);
  assert.deepEqual(conflicts(before, [saved(DATE, 'own-a', 'own-b')]), []);
  assert.deepEqual(conflicts(before, [saved(DATE, 'own-a', 'own-d')]), []);
  assert.deepEqual(conflicts(before, [saved(DATE, 'own-b', 'own-c', 'own-d')]), overDay(DATE, 'own-d'));
});

test('checks moved workouts against the destination date and ignores legacy invalid calendar keys', () => {
  const original = saved(DATE, 'own-a');
  const atDestination = saved(OTHER_DATE, 'own-b', 'own-c');
  assert.deepEqual(conflicts([original, atDestination], [atDestination, { ...original, d: OTHER_DATE }]),
    overDay(OTHER_DATE, 'own-a'));
  for (const day of ['2026-02-30', '2026-11-31', '2026-12-2', '2026-12-12T01:00:00Z', undefined]) {
    assert.deepEqual(conflicts([], [saved(day, 'own-a', 'own-b', 'own-c')]), []);
  }
  assert.deepEqual(conflicts([], [saved('2028-02-29', 'own-a', 'own-b', 'own-c')]),
    [{ date: '2028-02-29', count: 3, limit: 2, addedExerciseIds: ['own-a', 'own-b', 'own-c'] }]);
});

test('requires an explicit canonical ID lookup and leaves the supplied snapshots unchanged', () => {
  const next = [first, saved(DATE, 'own-c')];
  const original = structuredClone(next);
  assert.throws(() => workoutQuotaConflicts([first], next), { name: 'TypeError' });
  assert.deepEqual(conflicts([first], next), overDay(DATE, 'own-c'));
  assert.deepEqual(next, original);
});

test('requires an actual calendar date on a new workout and permits fixing the date on an older one', () => {
  const missing = identified('m', undefined);
  const invalid = identified('i', '2026-02-30', 'own-a');
  const valid = identified('v', '2028-02-29', 'own-b');
  assert.deepEqual(badDates(null, [null, [], missing, invalid, valid]), [
    { workoutId: 'm', reason: 'new-workout' },
    { workoutId: 'i', reason: 'new-workout' },
  ]);
  assert.deepEqual(badDates([invalid], [{ ...invalid, d: DATE }]), []);
  assert.deepEqual(badDates([valid], [{ ...valid, d: '2027-02-29' }]), [{ workoutId: 'v', reason: 'date-changed' }]);
  assert.deepEqual(badDates([invalid], [{ ...invalid, d: null }]), [{ workoutId: 'i', reason: 'date-changed' }]);
  assert.deepEqual(badDates([], [{ d: { toString: null }, start: [] }]), [{ workoutId: '|', reason: 'new-workout' }]);
  const malformedDate = identified('object-date', { date: 'unknown' }, 'own-a');
  assert.deepEqual(badDates([malformedDate], [{ ...structuredClone(malformedDate), name: 'Corrected' }]), []);
  assert.deepEqual(badDates([malformedDate], [{ ...malformedDate, d: { date: 'different' } }]),
    [{ workoutId: 'object-date', reason: 'date-changed' }]);
});

test('permits correcting and removing undated history but requires a date for added completed work', () => {
  const before = identified('legacy', null, 'own-a', 'own-b');
  const correction = {
    ...before,
    name: 'Name correction',
    entries: [
      { id: 'own-b', sets: [{ done: true, w: 15 }] },
      { id: 'own-a', sets: [{ done: true, r: 10 }, { done: false }] },
      { id: 'own-c', sets: [{ done: true, phase: 'warmup' }] },
    ]
  };
  assert.deepEqual(badDates([before], [correction]), []);
  assert.deepEqual(badDates([before], [identified('legacy', null, 'own-a')]), []);
  assert.deepEqual(badDates([before], undefined), []);
  assert.deepEqual(badDates([before], [identified('legacy', null, 'own-a', 'own-c')]),
    [{ workoutId: 'legacy', reason: 'new-completed-work' }]);
  correction.entries[1].sets[1].done = true;
  assert.deepEqual(badDates([before], [correction]), [{ workoutId: 'legacy', reason: 'new-completed-work' }]);
});

test('uses canonical aliases for legacy comparisons and treats a newly completed side as added work', () => {
  const alias = Object.keys(EXALIAS).find(id => String(Number(id)) === id && canonicalId(id) !== id);
  const old = {
    id: 17,
    entries: [{ id: Number(alias), sets: [{ done: false, sides: { L: { done: true }, R: { done: false } } }] }]
  };
  const corrected = structuredClone(old);
  corrected.entries[0].id = canonicalId(alias);
  corrected.entries[0].sets[0].sides.L.w = 7;
  assert.deepEqual(badDates([old], [corrected]), []);
  corrected.entries[0].sets[0].sides.R.done = true;
  assert.deepEqual(badDates([old], [corrected]), [{ workoutId: 17, reason: 'new-completed-work' }]);
});

test('preserves idless history by its date-and-start key without reusing one old row for two candidates', () => {
  const old = { ...saved('unknown-date', 'own-a'), start: 1_600_000_000_000 };
  const edited = { ...structuredClone(old), name: 'Corrected name' };
  assert.deepEqual(badDates([old], [edited]), []);
  const problem = { workoutId: 'unknown-date|1600000000000', reason: 'new-workout' };
  assert.deepEqual(badDates([old], [edited, structuredClone(edited)]), [problem]);
  assert.deepEqual(badDates([old], [{ ...edited, d: DATE }, edited]), []);

  const identifiedOld = { ...old, id: 'kept-id' };
  assert.deepEqual(badDates([identifiedOld], [{ ...identifiedOld, d: DATE }, identifiedOld]),
    [{ workoutId: 'kept-id', reason: 'new-workout' }]);
});
