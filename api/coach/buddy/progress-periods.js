import { weekKeyOf, weekStartOf } from '../core/streak.js';

export const PROGRESS_PERIODS = ['week', 'month'];
const CADENCE = { week: 'weekly', month: 'monthly' };
const DAY_MS = 86_400_000;
const DELIVERY_HOUR = 18;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

export const cadenceCoversPeriod = (cadence, period) => cadence === CADENCE[period] || cadence === 'both';
export const validProgressEpoch = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const utc = day => Date.parse(`${day}T00:00:00Z`);
const addDays = (day, count) => iso(utc(day) + count * DAY_MS);
export const validProgressDay = day => typeof day === 'string' && ISO_DAY.test(day) &&
  Number.isFinite(utc(day)) && iso(utc(day)) === day;

const formatters = new Map();
function formatterFor(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 128 || !IANA_ZONE.test(timeZone)) return null;
  if (!formatters.has(timeZone)) {
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
      });
    } catch { return null; }
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value);
    formatters.set(timeZone, formatter);
  }
  return formatters.get(timeZone);
}
export const validProgressZone = timeZone => !!formatterFor(timeZone);

function localTime(formatter, at) {
  const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function closedPeriod(period, day, profile) {
  const closedOn = period === 'week' ? weekKeyOf(day, weekStartOf(profile)) : day.slice(0, 7) + '-01';
  const month = new Date(utc(closedOn));
  const start = period === 'week' ? addDays(closedOn, -7) : iso(month.setUTCMonth(month.getUTCMonth() - 1));
  return { period, closedOn, start, through: addDays(closedOn, -1) };
}

// The last closed period becomes eligible at 18:00 on the calendar it closed in. The next day
// is a catch-up window, while enabling on or after the closing date never backfills that period.
export function dueProgressPeriods(preference, profile, at) {
  const formatter = formatterFor(preference.timeZone);
  if (!formatter || !validProgressEpoch(at)) return [];
  const local = localTime(formatter, at);
  return PROGRESS_PERIODS.map(period => closedPeriod(period, local.day, profile))
    .filter(({ period, closedOn, start }) => {
      const since = preference.since?.[period];
      if (!cadenceCoversPeriod(preference.cadence, period) || !validProgressEpoch(since)) return false;
      if (local.day > addDays(closedOn, 1) || (local.day === closedOn && local.hour < DELIVERY_HOUR)) return false;
      if (localTime(formatter, since).day >= closedOn) return false;
      const attemptedThrough = preference.attemptedThrough?.[period];
      return !attemptedThrough || attemptedThrough < start;
    });
}

export function hasProgressWorkout(profile, { start, through }) {
  return Array.isArray(profile?.workouts) && profile.workouts.some(workout =>
    validProgressDay(workout?.d) && workout.d >= start && workout.d <= through);
}
