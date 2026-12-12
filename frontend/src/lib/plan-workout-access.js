import { workoutQuotaConflicts } from '../../../api/coach/core/workout-access.js'
import { canonicalExId } from './exercises.js'
import { getLang } from './i18n-core.js'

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

export function workoutLimitMessage(limit) {
  return getLang() === 'pt-BR'
    ? `O plano Grátis permite registrar até ${limit} exercícios diferentes por dia. Seu treino continua aberto para ajuste.`
    : `The Free plan allows up to ${limit} different exercises per day. Your workout is still open for editing.`
}

export function workoutAccessIssue(error) {
  const code = error?.code || error?.data?.code
  if (error?.status !== 422 || !['workout-daily-limit', 'workout-date-invalid'].includes(code)) return null
  const conflicts = Array.isArray(error.data?.conflicts) ? error.data.conflicts : []
  const dates = [...new Set(conflicts.slice(0, 30).map(row => row?.date).filter(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)))]
  const workoutIds = [...new Set(conflicts.slice(0, 30).map(row => row?.workoutId).filter(id =>
    (typeof id === 'string' && id.length > 0 && id.length <= 160) || Number.isSafeInteger(id)))]
  return { code, dates, workoutIds }
}

// Under a quota rejection, retry only if the affected workouts or server revision change.
// An unrelated setting edit may clone the state, so comparing references would retry it too.
export function workoutAccessSnapshot(state, issue) {
  const workouts = state.workouts || []
  return JSON.stringify(issue.dates.length ? workouts.filter(workout => issue.dates.includes(workout?.d)) : workouts)
}
