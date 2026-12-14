import { completedWorkoutExerciseIds, workoutAccessKey } from '../../../api/coach/core/workout-access.js'
import { canonicalExId } from './exercises.js'
import { todayISO } from './format.js'
import { addDays } from './recap-period.ts'
import { workoutDay } from './history.js'

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

function validDay(day) {
  if (typeof day !== 'string' || !ISO_DAY.test(day)) return false
  const date = new Date(day + 'T12:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
}

// This range is for history views. Sync and export continue to use the stored profile.
export function planHistoryWindow(appAccess, today = todayISO()) {
  const days = appAccess?.historyDays
  if (!Number.isSafeInteger(days) || days < 1 || !validDay(today)) return null
  const from = addDays(today, 1 - days)
  return validDay(from) ? { from, through: today } : null
}

export function historyDayVisible(day, window) {
  return !window || (validDay(day) && day >= window.from && day <= window.through)
}

// Keep settings and planning data available while limiting the recorded dates in a history view.
export function planHistoryState(state, window) {
  if (!window) return state
  const visible = day => historyDayVisible(day, window)
  const datedEntries = entries => Object.fromEntries(Object.entries(entries || {}).filter(([, value]) => visible(value?.d)))
  return {
    ...state,
    workouts: (state.workouts || []).filter(workout => visible(workoutDay(workout))),
    dayNotes: Object.fromEntries(Object.entries(state.dayNotes || {}).filter(([day]) => visible(day))),
    recoverySessions: datedEntries(state.recoverySessions),
    activities: datedEntries(state.activities),
    bodyweight: (state.bodyweight || []).filter(entry => visible(entry?.d)),
  }
}

export function workoutsWithAccessIssue(workouts, issue) {
  if (!issue) return []
  const dates = new Set(issue.dates)
  const ids = new Set(issue.workoutIds)
  const listed = (workouts || []).filter(Boolean)
  const quotaConflicts = new Map((issue.quotaConflicts || []).map(({ date, workoutIds, addedExerciseIds }) =>
    [date, { workoutIds: new Set(workoutIds), exercises: new Set(addedExerciseIds.map(canonicalExId)) }]))
  const matching = listed.filter(workout => {
    const key = workoutAccessKey(workout)
    if (ids.has(key)) return true
    const day = workoutDay(workout)
    const conflict = quotaConflicts.get(day)
    if (conflict?.workoutIds.size) return workout.d === day && conflict.workoutIds.has(key)
    if (conflict?.exercises.size) {
      return workout.d === day && [...completedWorkoutExerciseIds(workout, canonicalExId)].some(id => conflict.exercises.has(id))
    }
    return dates.has(day)
  })
  return issue.code === 'workout-date-invalid' && !matching.length
    ? listed.filter(workout => !validDay(workout.d))
    : matching
}
