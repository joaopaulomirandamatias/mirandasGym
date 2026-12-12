import { dayIn } from '../../integrations/calendar.js';
import { validProgressDay, validProgressEpoch, validProgressZone } from '../buddy/progress-periods.js';
import { progressReportPeriods } from './progress-report-periods.js';

const MINUTE_MS = 60_000;
const sessionsIn = ({ from, to, sessions }) => ({ from, to, sessions });
const count = value => Number.isSafeInteger(value) && value >= 0;
const isPeriod = value => value === 'week' || value === 'month';
const span = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

function validComparisonRange(range, days) {
  return validProgressDay(range?.from) && validProgressDay(range?.to) &&
    span(range.from, range.to) === days && count(range.sessions);
}

// Re-project at the provider boundary, so even an internal caller cannot accidentally send more
// of a profile than the user-facing disclosure lists.
export function boundedProgressAnalysisFacts(facts) {
  const { period, from, through, activeDays, sessions, recordedMinutes, comparison } = facts || {};
  if (!isPeriod(period) || !validProgressDay(from) || !validProgressDay(through)) return null;
  const daysObserved = span(from, through);
  const maxDays = period === 'week' ? 7 : 31;
  if (daysObserved < 1 || daysObserved > maxDays ||
      !count(activeDays) || activeDays < 1 || activeDays > daysObserved ||
      !count(sessions) || sessions < activeDays ||
      (recordedMinutes !== null && !count(recordedMinutes))) return null;

  let comparable = null;
  if (comparison !== null) {
    const { days, current, previous } = comparison || {};
    if (!count(days) || days < 1 || days > daysObserved ||
        !validComparisonRange(current, days) || !validComparisonRange(previous, days) ||
        current.from !== from || current.to > through || current.sessions > sessions ||
        previous.to >= from || previous.sessions === 0) return null;
    comparable = { days, current: sessionsIn(current), previous: sessionsIn(previous) };
  }
  return { period, from, through, activeDays, sessions, recordedMinutes, comparison: comparable };
}

/** Only the facts displayed in the Central for the selected period, sourced from the profile. */
export function progressAnalysisFacts(profile, options) {
  const { period, start, at, timeZone = 'UTC' } = options || {};
  if (!isPeriod(period) || !validProgressDay(start) ||
      !validProgressEpoch(at) || !validProgressZone(timeZone)) return null;
  const today = dayIn(at, timeZone);
  const report = progressReportPeriods(profile, { period, today, anchor: start });
  if (!report || report.range.from !== start || report.totals.sessions === 0) return null;

  const { range, totals, comparison } = report;
  return boundedProgressAnalysisFacts({
    period,
    from: range.from,
    through: range.through,
    activeDays: totals.activeDays,
    sessions: totals.sessions,
    recordedMinutes: totals.timedSessions > 0 ? Math.floor(totals.durationMs / MINUTE_MS) : null,
    comparison: comparison.previous.sessions > 0 ? {
      days: comparison.days,
      current: sessionsIn(comparison.current),
      previous: sessionsIn(comparison.previous),
    } : null,
  });
}
