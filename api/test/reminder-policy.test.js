import assert from 'node:assert/strict';
import test from 'node:test';
import { reminderAllowedAt, reminderOccursOn, reminderQuietStartsWithin } from '../reminder-policy.js';

const at = value => Date.parse(value);
const policy = (from, to, timeZone = 'UTC', pauseUntil = null) => ({
  reminderPolicy: { quiet: { on: true, from, to, timeZone }, pauseUntil },
});

test('older profiles and malformed or disabled quiet hours leave reminders enabled', () => {
  const when = at('2026-12-05T23:00:00Z');
  const cases = [
    undefined, {}, { reminderPolicy: null }, { reminderPolicy: { quiet: { on: false, from: '22:00', to: '07:00', timeZone: 'UTC' } } },
    policy('24:00', '07:00'), policy('22:00', '07:60'), policy('9:00', '07:00'), policy('22:00', '22:00'),
    policy('22:00', '07:00', 'Invalid/Zone'), policy('22:00', '07:00', '+00:00'),
  ];
  for (const state of cases) {
    assert.equal(reminderAllowedAt(state, when, 'Invalid/Zone'), true);
    assert.equal(reminderQuietStartsWithin(state, when, 3600, 'Invalid/Zone'), null);
  }
});

test('weekday preferences are independent and absent, blank, or malformed values retain the default', () => {
  const state = { reminderPolicy: { workoutDays: [1, 4], nudgeDays: [2], checkinDays: [0, 6] } };
  for (const weekday of [0, 1, 2, 3, 4, 5, 6]) {
    assert.equal(reminderOccursOn(state, 'workout', weekday), [1, 4].includes(weekday));
    assert.equal(reminderOccursOn(state, 'nudge', weekday), weekday === 2);
    assert.equal(reminderOccursOn(state, 'checkin', weekday), [0, 6].includes(weekday));
  }
  for (const workoutDays of [undefined, null, '', [], ['1'], [1, 1], [6, 7], new Array(1), { Monday: true }]) {
    assert.equal(reminderOccursOn({ reminderPolicy: { workoutDays } }, 'workout', 3), true);
  }
});

test('quiet hours use a half-open interval within a day', () => {
  const state = policy('12:00', '12:25');
  assert.equal(reminderAllowedAt(state, at('2026-12-05T11:59:59.999Z')), true);
  assert.equal(reminderAllowedAt(state, at('2026-12-05T12:00:00.000Z')), false);
  assert.equal(reminderAllowedAt(state, at('2026-12-05T12:24:59.999Z')), false);
  assert.equal(reminderAllowedAt(state, at('2026-12-05T12:25:00.000Z')), true);
});

test('quiet hours across midnight retain both sides of the interval', () => {
  const state = policy('22:00', '07:00', 'America/Belem');
  assert.equal(reminderAllowedAt(state, at('2026-12-06T00:59:59.999Z')), true);
  assert.equal(reminderAllowedAt(state, at('2026-12-06T01:00:00.000Z')), false);
  assert.equal(reminderAllowedAt(state, at('2026-12-06T06:00:00.000Z')), false);
  assert.equal(reminderAllowedAt(state, at('2026-12-06T09:59:59.999Z')), false);
  assert.equal(reminderAllowedAt(state, at('2026-12-06T10:00:00.000Z')), true);
});

test('saved valid time zone wins and a bad saved name uses the caller’s valid fallback', () => {
  const when = at('2026-12-05T00:30:00Z');
  const explicit = policy('22:00', '07:00', 'UTC');
  assert.equal(reminderAllowedAt(explicit, when, 'America/Belem'), false);
  assert.equal(reminderAllowedAt(policy('22:00', '07:00', 'America/Belem'), when, 'UTC'), true);
  const invalid = policy('22:00', '07:00', 'Not/AZone');
  assert.equal(reminderAllowedAt(invalid, when, 'America/Belem'), true);
  assert.equal(reminderQuietStartsWithin(invalid, when, 3600, 'America/Belem'), 1800);
});

test('temporary pause applies independently and expires at the exact supplied epoch', () => {
  const resume = at('2026-12-05T11:59:59.500Z');
  const state = { reminderPolicy: { pauseUntil: resume, quiet: { on: true, from: 'invalid' } } };
  assert.equal(reminderAllowedAt(state, resume - 1), false);
  assert.equal(reminderAllowedAt(state, resume), true);
  assert.equal(reminderAllowedAt(state, resume + 1), true);
  assert.equal(reminderAllowedAt({ reminderPolicy: { pauseUntil: String(resume) } }, resume - 1), true);
  assert.equal(reminderAllowedAt({ reminderPolicy: { pauseUntil: Infinity } }, resume - 1), true);
  const quiet = policy('12:00', '12:01', 'UTC', resume + 5000);
  assert.equal(reminderAllowedAt(quiet, resume), false);
  assert.equal(reminderQuietStartsWithin(quiet, resume, 10), 0);
  assert.equal(reminderAllowedAt(quiet, resume + 5000), false, 'quiet still applies after the pause');
});

test('push TTL includes an exact endpoint and rounds down without crossing into quiet hours', () => {
  const state = policy('00:00', '00:01', 'Asia/Kathmandu');
  const start = at('2026-12-05T18:15:00Z');
  assert.equal(reminderQuietStartsWithin(state, start - 3600001, 3600), null);
  assert.equal(reminderQuietStartsWithin(state, start - 3600000, 3600), 3600);
  assert.equal(reminderQuietStartsWithin(state, start - 12345, 60), 12);
  assert.equal(reminderQuietStartsWithin(state, start - 1, 1), 0);
  assert.equal(reminderQuietStartsWithin(state, start - 1, 0), null);
  assert.equal(reminderQuietStartsWithin(state, start, 3600), 0);
  assert.equal(reminderQuietStartsWithin(state, start + 60000, 3600), null);
  assert.equal(reminderQuietStartsWithin(state, NaN, 3600), null);
  assert.equal(reminderQuietStartsWithin(state, start, -1), null);
});

test('push TTL enters silence at a forward DST jump and skips a wholly missing range', () => {
  const when = at('2026-03-08T06:59:29.500Z');
  const skippedStart = policy('02:30', '03:15', 'America/New_York');
  assert.equal(reminderAllowedAt(skippedStart, at('2026-03-08T06:59:59.999Z')), true);
  assert.equal(reminderAllowedAt(skippedStart, at('2026-03-08T07:00:00.000Z')), false);
  assert.equal(reminderQuietStartsWithin(skippedStart, when, 30), null);
  assert.equal(reminderQuietStartsWithin(skippedStart, when, 31), 30);
  assert.equal(reminderQuietStartsWithin(policy('02:10', '02:20', 'America/New_York'), when, 3600), null);
});

test('push TTL accounts for a repeated range and a backward DST jump directly into silence', () => {
  const repeated = policy('01:15', '01:30', 'America/New_York');
  const when = at('2026-11-01T05:45:00Z');
  assert.equal(reminderQuietStartsWithin(repeated, when, 1799), null);
  assert.equal(reminderQuietStartsWithin(repeated, when, 1800), 1800);
  const jumpsIntoRange = policy('00:55', '01:05', 'America/New_York');
  const before = at('2026-11-01T05:59:30Z');
  assert.equal(reminderQuietStartsWithin(jumpsIntoRange, before, 30), 30);
  const extended = policy('02:15', '02:45', 'America/New_York');
  assert.equal(reminderQuietStartsWithin(extended, when, 3600), null);
});

test('push TTL handles zones with a 30-minute DST change', () => {
  const state = policy('02:05', '02:40', 'Australia/Lord_Howe');
  const before = at('2026-10-03T15:29:00Z');
  assert.equal(reminderAllowedAt(state, before), true);
  assert.equal(reminderAllowedAt(state, before + 60000), false);
  assert.equal(reminderQuietStartsWithin(state, before, 60), 60);
});
