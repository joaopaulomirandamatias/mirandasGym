import { excusedOn } from './day-notes.js'
import { daySessions } from './day-sessions.js'
import { todayISO, weekKey, weekStartOf } from './format.js'
import { workoutDay } from './history.js'
import { historyDayVisible, planHistoryWindow } from './plan-history-access.js'
import { addDays } from './recap-period.ts'
import { scheduleModeOf } from './rotation.js'
import { hasCompletedWork } from './workout-model.js'

const weekdayOf = iso => new Date(iso + 'T12:00:00').getDay()

function workoutLog(workouts, from, to, today, window) {
  const log = new Map()
  for (const workout of workouts) {
    const iso = workoutDay(workout)
    if (!iso || iso < from || iso > to || (iso < today && !historyDayVisible(iso, window))) continue
    const day = log.get(iso) || { count: 0, ids: new Set() }
    day.count++
    const attributed = (workout.entries || []).filter(entry => entry?.rid)
    // A combined workout can still name a routine whose exercises were all skipped.
    const ids = attributed.length
      ? attributed.filter(entry => entry.sets?.some(hasCompletedWork)).map(entry => entry.rid)
      : (Array.isArray(workout.routineIds) && workout.routineIds.length ? workout.routineIds : [workout.routineId])
    for (const id of ids) if (id) day.ids.add(id)
    log.set(iso, day)
  }
  return log
}

function dayStatus(day, log, today) {
  if (!day.routines.length) return 'extra'
  if (log && day.routines.every(routine => log.ids.has(routine.id))) return 'done'
  if (log && day.routines.some(routine => log.ids.has(routine.id))) return 'partial'
  if (!log && day.excused) return 'excused'
  return day.iso < today ? 'open' : 'planned'
}

function nextSuggestion(state, plan, log, start, today) {
  if (state.active) return null
  const destinations = plan.filter(day => day.iso >= today && !day.sessions.length &&
    !Object.hasOwn(state.dayPlan, day.iso) && !log.has(day.iso) && !day.excused)
  if (!destinations.length) return null

  const source = plan.slice().reverse().find(day => {
    if (day.iso >= today || day.excused || day.sessions.length !== 1 || day.sessions[0].length !== 1 || day.routines.length !== 1) return false
    const [routineId] = day.sessions[0]
    return !plan.some(other => (other.iso >= today && other.routines.some(routine => routine.id === routineId)) ||
      (other.iso >= day.iso && other.iso <= today && log.get(other.iso)?.ids.has(routineId)))
  })
  if (!source) return null

  const [{ id: routineId, name }] = source.routines
  const counts = Array(7).fill(0)
  for (const [iso, entry] of log) {
    if (iso < start && entry.ids.has(routineId)) counts[weekdayOf(iso)]++
  }
  // Retain the earliest available date when sample counts are tied.
  const destination = destinations.reduce((best, day) =>
    counts[weekdayOf(day.iso)] > counts[weekdayOf(best.iso)] ? day : best)
  return { from: source.iso, to: destination.iso, routineId, name, occurrences: counts[weekdayOf(destination.iso)] }
}

/** Compare the effective fixed plan and visible workout history without changing either. */
export function buddyRoutineReview(S, today = todayISO(), appAccess) {
  const empty = { days: [], suggestion: null }
  if (!S) return empty
  const state = { ...S, routines: (S.routines || []).filter(Boolean), week: S.week || {}, dayPlan: S.dayPlan || {} }
  if (scheduleModeOf(state) !== 'week') return empty

  const start = weekKey(today, weekStartOf(state))
  const window = planHistoryWindow(appAccess, today)
  const routinesById = new Map(state.routines.filter(routine => routine.ex?.length).map(({ id, name }) => [id, { id, name }]))
  const fullPlan = Array.from({ length: 7 }, (_, offset) => {
    const iso = addDays(start, offset)
    const sessions = daySessions(state, iso, today)
    return { iso, sessions, routines: sessions.flat().map(id => routinesById.get(id)).filter(Boolean), excused: excusedOn(state, iso) }
  })
  const recurring = Object.values(state.week).some(ids => [].concat(ids || []).some(id => routinesById.has(id)))
  if (!recurring && !fullPlan.some(day => day.routines.length)) return empty

  const plan = fullPlan.filter(day => day.iso >= today || historyDayVisible(day.iso, window))
  const log = workoutLog(state.workouts || [], addDays(start, -28), addDays(start, 6), today, window)
  const days = plan.filter(day => day.routines.length || log.has(day.iso)).map(day => {
    const entry = log.get(day.iso)
    return { iso: day.iso, routines: day.routines, logged: entry?.count || 0, status: dayStatus(day, entry, today) }
  })
  return { days, suggestion: nextSuggestion(state, plan, log, start, today) }
}
