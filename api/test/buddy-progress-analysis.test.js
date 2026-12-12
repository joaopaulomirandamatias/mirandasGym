import assert from 'node:assert/strict';
import { test } from 'node:test';
import { progressAnalysisFacts } from '../coach/core/progress-analysis.js';
import { progressReportPeriods } from '../coach/core/progress-report-periods.js';

const date = value => Date.parse(value);
const NOVEMBER_WEEK = { period: 'week', start: '2026-11-30', at: date('2026-12-07T01:00:00Z'), timeZone: 'America/Sao_Paulo' };

function workout(d, durationMs = 30 * 60_000, other = {}) {
  const start = date(d + 'T12:00:00Z');
  return { d, start, end: start + durationMs, ...other };
}

test('projects only aggregate facts using canonical days and the selected time zone', () => {
  const base = {
    uid: 'do-not-include-owner',
    bodyweight: [{ d: '2026-11-30', w: 85 }],
    customEx: [{ id: 'do-not-include-exercise', n: 'Exercise name' }],
    workouts: [
      workout('2026-11-25'),
      workout('2026-11-30', 30 * 60_000, { id: 'do-not-include-workout' }),
      workout('2026-12-06', 20 * 60_000, { notes: 'do-not-include-notes' }),
      { d: '2026-12-06', start: 300, end: 100, exercise: 'do-not-include-exercises' },
      workout('2026-12-07', 45 * 60_000),
      { ...workout('2026-11-30'), d: '2026-11-31' },
    ],
  };
  const profile = Object.freeze({ ...base, workouts: Object.freeze(base.workouts.map(Object.freeze)) });
  const facts = progressAnalysisFacts(profile, NOVEMBER_WEEK);
  assert.deepEqual(facts, {
    period: 'week', from: '2026-11-30', through: '2026-12-06',
    activeDays: 2, sessions: 3, recordedMinutes: 50,
    comparison: {
      days: 7,
      current: { from: '2026-11-30', to: '2026-12-06', sessions: 3 },
      previous: { from: '2026-11-23', to: '2026-11-29', sessions: 1 },
    },
  });
  assert.equal(JSON.stringify(facts).includes('do-not-include'), false);
  assert.equal(progressAnalysisFacts(profile, { ...NOVEMBER_WEEK, start: '2026-12-07' }), null);
  assert.equal(progressAnalysisFacts(profile, { ...NOVEMBER_WEEK, start: '2026-12-07', timeZone: 'UTC' })?.sessions, 1);
});

test('compares only equivalent days against a shorter leap month without clipping month totals', () => {
  const profile = { workouts: ['2024-02-29', '2024-03-29', '2024-03-30', '2024-03-31'].map(day => workout(day)) };
  const options = { period: 'month', start: '2024-03-01', at: date('2024-04-01T12:00:00Z') };
  assert.deepEqual(progressAnalysisFacts(profile, options), {
    period: 'month', from: '2024-03-01', through: '2024-03-31',
    activeDays: 3, sessions: 3, recordedMinutes: 90,
    comparison: {
      days: 29,
      current: { from: '2024-03-01', to: '2024-03-29', sessions: 1 },
      previous: { from: '2024-02-01', to: '2024-02-29', sessions: 1 },
    },
  });
});

test('an open January compares its elapsed portion against December across years', () => {
  const profile = { workouts: ['2025-12-05', '2025-12-06', '2026-01-05', '2026-01-06'].map(day => workout(day)) };
  const facts = progressAnalysisFacts(profile, { period: 'month', start: '2026-01-01', at: date('2026-01-05T23:30:00Z') });
  assert.equal(facts.sessions, 1);
  assert.deepEqual(facts.comparison, {
    days: 5,
    current: { from: '2026-01-01', to: '2026-01-05', sessions: 1 },
    previous: { from: '2025-12-01', to: '2025-12-05', sessions: 1 },
  });
});

for (const [weekStart, start] of [[1, '2025-12-29'], [0, '2025-12-28'], [6, '2025-12-27']]) {
  test(`validates the canonical week start across years for weekStart ${weekStart}`, () => {
    const profile = { weekStart, workouts: [workout('2026-01-01')] };
    const options = { period: 'week', start, at: date('2026-01-01T12:00:00Z') };
    const facts = progressAnalysisFacts(profile, options);
    assert.equal(facts.from, start);
    assert.equal(facts.through, '2026-01-01');
    assert.equal(progressAnalysisFacts(profile, { ...options, start: '2026-01-01' }), null);
  });
}

test('unknown durations remain distinct from a valid duration shorter than one minute', () => {
  const profile = {
    workouts: [
      { d: '2026-11-30', durationMs: 500 },
      { d: '2026-12-01', start: '100', end: '95' },
      { d: '2026-12-02', start: '5e400', end: 123 },
      { d: '2026-12-03', start: '  ', end: 4_000 },
    ],
  };
  assert.deepEqual(progressAnalysisFacts(profile, NOVEMBER_WEEK), {
    period: 'week', from: '2026-11-30', through: '2026-12-06',
    activeDays: 4, sessions: 4, recordedMinutes: null, comparison: null,
  });
  profile.workouts.push({ d: '2026-12-01', start: '1000', end: '46000' });
  assert.equal(progressAnalysisFacts(profile, NOVEMBER_WEEK).recordedMinutes, 0);
});

test('the UI report and projection use the same day, session, duration and comparison calculations', () => {
  const profile = {
    workouts: [workout('2026-11-24', 75_000), workout('2026-11-30', 45_000), workout('2026-11-30', 20_000), workout('2026-12-01', -160)],
  };
  const ui = progressReportPeriods(profile, { period: 'week', today: '2026-12-02', anchor: '2026-11-30' });
  const facts = progressAnalysisFacts(profile, { ...NOVEMBER_WEEK, at: date('2026-12-02T12:00:00Z') });
  assert.equal(facts.activeDays, ui.totals.activeDays);
  assert.equal(facts.sessions, ui.totals.sessions);
  assert.equal(facts.recordedMinutes, Math.floor(ui.totals.durationMs / 60_000));
  assert.equal(facts.through, ui.range.through);
  assert.equal(facts.comparison.days, ui.comparison.days);
  assert.equal(facts.comparison.current.sessions, ui.comparison.current.sessions);
  assert.equal(facts.comparison.previous.sessions, ui.comparison.previous.sessions);
});

test('invalid or future selection and an empty or unreadable period yield no model facts', () => {
  const profile = { workouts: [workout('2026-11-30')] };
  for (const invalid of [
    { period: 'quarter' }, { start: '2026-11-29' }, { start: '2026-12-32' }, { start: '2026-12-07' },
    { start: null }, { timeZone: 'Nowhere/Invalid' }, { timeZone: '+03:00' }, { timeZone: null }, { at: Infinity }, { at: '2026-12-06' },
  ]) {
    assert.equal(progressAnalysisFacts(profile, { ...NOVEMBER_WEEK, ...invalid }), null);
  }
  assert.equal(progressAnalysisFacts(profile, {}), null);
  assert.equal(progressAnalysisFacts(profile, null), null);
  assert.equal(progressAnalysisFacts(null, NOVEMBER_WEEK), null);
  assert.equal(progressAnalysisFacts({ workouts: true }, NOVEMBER_WEEK), null);
  assert.equal(progressAnalysisFacts({ workouts: [workout('2026-11-25')] }, NOVEMBER_WEEK), null);
});
