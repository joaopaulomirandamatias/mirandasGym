import { todayISO } from './format.js'
import { workoutDay } from './history.js'
import { addDays } from './recap-period.ts'
import { hasCompletedWork } from './workout-model.js'

const BREAK_DAYS = 14
const calendarDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && addDays(value, 0) === value

/** The most recent logged day eligible for a return suggestion. Keep it out of the copy. */
export function buddyReturnDay(state, today = todayISO()) {
  if (state?.active || !Array.isArray(state?.workouts)) return null
  const cutoff = addDays(today, -BREAK_DAYS)
  let lastDay = null
  for (const workout of state.workouts) {
    const day = workoutDay(workout)
    if (!calendarDay(day) || day > today || (lastDay && day <= lastDay)) continue
    if (!Array.isArray(workout.entries) || !workout.entries.some(entry => Array.isArray(entry?.sets) && entry.sets.some(hasCompletedWork))) continue
    if (day > cutoff) return null
    lastDay = day
  }

  const preference = state.buddyReturn
  if (preference?.lastDay === lastDay &&
    (preference.until === null || (calendarDay(preference.until) && preference.until > today))) return null
  return lastDay
}

/** Reject stale menu choices when sync or a new workout changed the suggestion. */
export function buddyReturnPreference(state, today, expectedDay, delay) {
  if (!expectedDay || buddyReturnDay(state, today) !== expectedDay) return null
  if (delay !== null && delay !== 7 && delay !== 14) return null
  return { lastDay: expectedDay, until: delay === null ? null : addDays(today, delay) }
}
