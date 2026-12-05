import { dayIn } from '../../integrations/calendar.js';

const MAX_WEEKLY_COUNT = 99;
const DAY_MS = 24 * 60 * 60 * 1000;
const isWeeklyGoal = value => Number.isInteger(value) && value >= 1 && value <= 7;

// Project only the two numeric fields in the separate disclosure, even at the provider boundary.
export function boundedTrainingProgress(progress) {
  const count = progress?.sessionsThisWeek;
  if (!Number.isInteger(count) || count < 0 || count > MAX_WEEKLY_COUNT) return null;
  const goal = progress.weeklyGoal;
  return { sessionsThisWeek: count, ...(isWeeklyGoal(goal) ? { weeklyGoal: goal } : {}) };
}

export function summarizeTrainingProgress(profile, now) {
  if (!Array.isArray(profile?.workouts)) return null;
  const today = dayIn(now, profile.reminder?.tz || profile.checkinReminder?.tz);
  const day = new Date(today + 'T00:00:00Z');
  const weekStart = profile.weekStart === 0 || profile.weekStart === 6 ? profile.weekStart : 1;
  const elapsed = (day.getUTCDay() - weekStart + 7) % 7;
  const dates = new Set(Array.from({ length: elapsed + 1 }, (_, offset) =>
    new Date(day.getTime() - offset * DAY_MS).toISOString().slice(0, 10)));
  let sessionsThisWeek = 0;
  for (const workout of profile.workouts) {
    if (dates.has(workout?.d) && ++sessionsThisWeek === MAX_WEEKLY_COUNT) break;
  }
  // Fixed week keeps the previous rotation settings for a later restart. That saved target is inactive.
  const weeklyGoal = profile.scheduleMode === 'week' ? undefined : profile.weekTarget;
  return boundedTrainingProgress({ sessionsThisWeek, weeklyGoal });
}
