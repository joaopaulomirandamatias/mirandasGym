import { completedWorkoutExerciseIds, workoutAccessKey, workoutQuotaConflicts } from '../../../api/coach/core/workout-access.js'
import { canonicalExId } from './exercises.js'
import { getLang } from './i18n-core.js'

export { workoutAccessKey }

export function planWorkoutQuotaConflicts(previous, next, appAccess) {
  const limit = appAccess?.dailyExerciseLimit
  if (!Number.isSafeInteger(limit) || limit < 1) return []
  return workoutQuotaConflicts(previous, next, { canonicalId: canonicalExId, limit })
}

export function dailyWorkoutConflict(workouts, candidate, appAccess, replacedId) {
  const limit = appAccess?.dailyExerciseLimit
  if (!candidate || !Number.isSafeInteger(limit) || limit < 1) return null
  const previous = workouts.filter(workout => workout?.d === candidate.d)
  const next = previous.filter(workout => replacedId == null || workout.id !== replacedId)
  next.push(candidate)
  return planWorkoutQuotaConflicts(previous, next, appAccess)[0] ?? null
}

export function restoresConfirmedExercises(workouts, workoutId, { date, addedExerciseIds }) {
  const confirmed = new Set()
  let sameWorkout = false
  for (const workout of workouts) {
    if (workout?.d !== date) continue
    if (workoutAccessKey(workout) === workoutId) sameWorkout = true
    for (const id of completedWorkoutExerciseIds(workout, canonicalExId)) confirmed.add(id)
  }
  return sameWorkout && addedExerciseIds.every(id => confirmed.has(id))
}

export function workoutLimitMessage(limit) {
  return getLang() === 'pt-BR'
    ? `O plano Grátis permite registrar até ${limit} exercícios diferentes por dia. Seu treino continua aberto para ajuste.`
    : `The Free plan allows up to ${limit} different exercises per day. Your workout is still open for editing.`
}

export function workoutAccessIssue(error) {
  const code = error?.code || error?.data?.code
  if (error?.status !== 422 || !['workout-daily-limit', 'workout-date-invalid'].includes(code)) return null
  const conflicts = Array.isArray(error.data?.conflicts) ? error.data.conflicts.slice(0, 30) : []
  const validId = id => (typeof id === 'string' && id.length > 0 && id.length <= 160) || Number.isSafeInteger(id)
  const dates = [...new Set(conflicts.map(row => row?.date).filter(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)))]
  const workoutIds = [...new Set(conflicts.map(row => row?.workoutId).filter(validId))]
  const quotaConflicts = code === 'workout-daily-limit' ? conflicts.filter(row => dates.includes(row?.date)).map(row => ({
    date: row.date,
    workoutIds: Array.isArray(row.workoutIds) ? row.workoutIds.slice(0, 30).filter(validId) : [],
    addedExerciseIds: Array.isArray(row.addedExerciseIds) ? row.addedExerciseIds.slice(0, 30).filter(id => typeof id === 'string' && validId(id)) : [],
  })) : []
  return { code, dates, workoutIds, ...(quotaConflicts.length ? { quotaConflicts } : {}) }
}

// Under a quota rejection, retry only if the affected workouts or server revision change.
// An unrelated setting edit may clone the state, so comparing references would retry it too.
export function workoutAccessSnapshot(state, issue) {
  const workouts = state.workouts || []
  return JSON.stringify(issue.dates.length ? workouts.filter(workout => issue.dates.includes(workout?.d)) : workouts)
}
