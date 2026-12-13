import { weekKeyOf, weekStartOf } from './streak.js';

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isoOfDay = day => new Date(day * DAY_MS).toISOString().split('T')[0];

// Saved workout dates name calendar days independently of the report's time zone.
function dayOfIso(iso) {
  if (typeof iso !== 'string' || !ISO_DAY.test(iso)) return null;
  const day = Date.parse(iso + 'T00:00:00Z') / DAY_MS;
  return Number.isFinite(day) && isoOfDay(day) === iso ? day : null;
}

function startOfMonth(day, shift = 0) {
  const date = new Date(day * DAY_MS);
  return date.setUTCMonth(date.getUTCMonth() + shift, 1) / DAY_MS;
}

function periodBounds(day, period, weekStart) {
  if (period === 'month') {
    return {
      from: startOfMonth(day),
      next: startOfMonth(day, 1),
      previous: startOfMonth(day, -1),
    };
  }
  const from = dayOfIso(weekKeyOf(isoOfDay(day), weekStart));
  return from === null ? null : { from, next: from + 7, previous: from - 7 };
}

const emptyTotals = () => ({ sessions: 0, durationMs: 0, timedSessions: 0 });

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

function countsByDay(workouts, from, through) {
  const daily = new Map();
  for (const workout of workouts) {
    const day = dayOfIso(workout?.d);
    if (day === null || day < from || day > through) continue;
    const entry = daily.get(day) || emptyTotals();
    const start = timestamp(workout.start);
    const end = timestamp(workout.end);
    const durationMs = start !== null && end !== null ? end - start : 0;
    entry.sessions++;
    // Old imports without a usable clock still count as sessions and active days.
    if (durationMs > 0 && Number.isSafeInteger(durationMs)) {
      entry.durationMs += durationMs;
      entry.timedSessions++;
    }
    daily.set(day, entry);
  }
  return daily;
}

function observations(daily, from, length) {
  return Array.from({ length }, (_, index) => {
    const day = from + index;
    return { iso: isoOfDay(day), ...(daily.get(day) || emptyTotals()) };
  });
}

function summarize(days) {
  const totals = { activeDays: 0, ...emptyTotals() };
  for (const day of days) {
    totals.activeDays += Number(day.sessions > 0);
    totals.sessions += day.sessions;
    totals.durationMs += day.durationMs;
    totals.timedSessions += day.timedSessions;
  }
  return totals;
}

/** Milestones use the report's dates and durations across the supplied, visible history. */
export function progressMilestones(profile, today) {
  const asOf = dayOfIso(today);
  const totals = { activeWeeks: 0, durationMs: 0, timedSessions: 0 };
  if (asOf === null || !Array.isArray(profile?.workouts)) return totals;

  const weeks = new Set();
  const weekStart = weekStartOf(profile);
  const daily = countsByDay(profile.workouts, -Infinity, asOf);
  for (const [day, entry] of daily) {
    weeks.add(weekKeyOf(isoOfDay(day), weekStart));
    totals.durationMs += entry.durationMs;
    totals.timedSessions += entry.timedSessions;
  }
  totals.activeWeeks = weeks.size;
  return totals;
}

// Both comparison windows cover the same number of days. Keep the full observed period's
// totals and daily rows separately when the previous calendar month is shorter.
export function progressReportPeriods(profile, { period = 'week', today, anchor = today } = {}) {
  const asOf = dayOfIso(today);
  const selected = dayOfIso(anchor);
  if (asOf === null || selected === null || (period !== 'week' && period !== 'month')) return null;

  const bounds = periodBounds(selected, period, weekStartOf(profile));
  if (!bounds || bounds.from > asOf || !ISO_DAY.test(isoOfDay(bounds.previous)) || !ISO_DAY.test(isoOfDay(bounds.next - 1))) return null;
  const { from, next, previous } = bounds;
  const to = next - 1;
  const through = Math.min(to, asOf);
  const observedDays = through - from + 1;
  const comparisonDays = Math.min(observedDays, from - previous);
  const workouts = Array.isArray(profile?.workouts) ? profile.workouts : [];
  const daily = countsByDay(workouts, previous, through);
  const days = observations(daily, from, observedDays);
  const comparable = days.slice(0, comparisonDays);
  const preceding = observations(daily, previous, comparisonDays);

  return {
    period,
    range: {
      from: isoOfDay(from),
      to: isoOfDay(to),
      through: isoOfDay(through),
      status: asOf < next ? 'current' : 'closed',
    },
    totals: summarize(days),
    days,
    comparison: {
      days: comparisonDays,
      current: { from: comparable[0].iso, to: comparable.at(-1).iso, ...summarize(comparable) },
      previous: { from: preceding[0].iso, to: preceding.at(-1).iso, ...summarize(preceding) },
    },
  };
}
