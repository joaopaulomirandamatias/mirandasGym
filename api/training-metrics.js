import { hasCompletedWorkoutWork, validWorkoutDay } from './coach/core/workout-access.js';

const DAY = 86_400_000;
const ACTIVATION = 7 * DAY;
const RETURN_FROM = 28 * DAY;
const RETURN_THROUGH = 35 * DAY;
const COHORT_AGE = 90 * DAY;
const CACHE_MS = 5 * 60_000;
const MIN_ACCOUNTS = 3;
const isoDay = at => new Date(at).toISOString().slice(0, 10);

function completedWeeks(at) {
  const utcDay = Math.floor(at / DAY) * DAY;
  const monday = utcDay - ((new Date(utcDay).getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: 4 }, (_, index) => {
    const start = monday - (4 - index) * ACTIVATION;
    return { from: isoDay(start), to: isoDay(start + 6 * DAY), activeAccounts: 0, activeDays: 0 };
  });
}

const workoutEpoch = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : null;

function workoutAge(workout, createdAt, generatedAt) {
  const start = workoutEpoch(workout?.start);
  const end = workoutEpoch(workout?.end);
  const at = end ?? start;
  if (at === null || at < createdAt || at > generatedAt) return Infinity;
  if (start !== null && (start < createdAt || start > at)) return Infinity;
  return at - createdAt;
}

function accountActivity(workouts, { createdAt, generatedAt, eligible, canReturn, from, to }) {
  const days = new Set();
  let activated = false, returned = false;
  for (const workout of workouts) {
    const date = workout?.d;
    const activityDay = typeof date === 'string' && date >= from && date <= to && !days.has(date) && validWorkoutDay(date);
    const age = eligible ? workoutAge(workout, createdAt, generatedAt) : Infinity;
    const firstWeek = !activated && age < ACTIVATION;
    const returnWeek = canReturn && !returned && age >= RETURN_FROM && age < RETURN_THROUGH;
    if ((!activityDay && !firstWeek && !returnWeek) || !hasCompletedWorkoutWork(workout)) continue;
    if (activityDay) days.add(date);
    if (firstWeek) activated = true;
    if (returnWeek) returned = true;
  }
  return { days, activated, returned };
}

/** Calculate aggregates from a registration snapshot and the training logs available now. */
export async function measureTrainingMetrics(accounts, readWorkouts, generatedAt) {
  const weeklyActivity = completedWeeks(generatedAt);
  const from = weeklyActivity[0].from, to = weeklyActivity.at(-1).to;
  const activation = { eligible: 0, completed: 0 };
  const retention = { eligible: 0, returned: 0 };
  let partial = false;

  for (const { id, created } of accounts) {
    let workouts;
    try { workouts = await readWorkouts(id); } catch { partial = true; continue; }
    const createdAt = typeof created === 'string' ? Date.parse(created) : NaN;
    const eligible = createdAt >= generatedAt - COHORT_AGE && createdAt <= generatedAt - ACTIVATION;
    const canReturn = eligible && createdAt <= generatedAt - RETURN_THROUGH;
    const { days, activated, returned } = accountActivity(workouts, { createdAt, generatedAt, eligible, canReturn, from, to });

    if (eligible) activation.eligible++;
    if (activated) activation.completed++;
    if (canReturn && activated) {
      retention.eligible++;
      if (returned) retention.returned++;
    }

    const activeWeeks = new Set();
    for (const date of days) {
      const week = weeklyActivity.find(row => date <= row.to);
      week.activeDays++;
      activeWeeks.add(week);
    }
    for (const week of activeWeeks) week.activeAccounts++;
  }

  return {
    generatedAt, partial,
    activation: activation.eligible >= MIN_ACCOUNTS ? activation : null,
    retention: retention.eligible >= MIN_ACCOUNTS ? retention : null,
    weeklyActivity: weeklyActivity.map(week => week.activeAccounts >= MIN_ACCOUNTS ? week
      : { ...week, activeAccounts: null, activeDays: null }),
  };
}

/** Share one slow read across requests and retain only the aggregate result. */
export function createTrainingMetrics({ accounts, readWorkouts, now = Date.now }) {
  let cached, pending, expiresAt = 0;
  return () => {
    const generatedAt = now();
    if (cached && generatedAt < expiresAt) return Promise.resolve(cached);
    if (!pending) {
      pending = measureTrainingMetrics(accounts(), readWorkouts, generatedAt).then(result => {
        cached = result;
        expiresAt = now() + CACHE_MS;
        return result;
      }).finally(() => { pending = null; });
    }
    return pending;
  };
}
