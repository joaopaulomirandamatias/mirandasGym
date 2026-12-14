import { describe, expect, it } from 'vitest'
import { historyDayVisible, planHistoryState, planHistoryWindow, workoutsWithAccessIssue } from './plan-history-access.js'
import { workoutAccessIssue } from './plan-workout-access.js'

const workout = (id, d, exercise, set = { done: true }) => ({ id, d, entries: [{ id: exercise, sets: [set] }] })
const quotaIssue = conflicts => workoutAccessIssue({ status: 422, data: { code: 'workout-daily-limit', conflicts } })

describe('plan history window', () => {
  it('includes today and the preceding 29 calendar days across a year boundary', () => {
    const window = planHistoryWindow({ historyDays: 30 }, '2027-01-12')
    expect(window).toEqual({ from: '2026-12-14', through: '2027-01-12' })
    expect(historyDayVisible('2026-12-13', window)).toBe(false)
    expect(historyDayVisible('2026-12-14', window)).toBe(true)
    expect(historyDayVisible('2027-01-12', window)).toBe(true)
    expect(historyDayVisible('2027-01-13', window)).toBe(false)
  })

  it('counts calendar days through leap day', () => {
    const window = planHistoryWindow({ historyDays: 30 }, '2028-03-01')
    expect(window.from).toBe('2028-02-01')
    expect(historyDayVisible('2028-02-29', window)).toBe(true)
    expect(historyDayVisible('2028-02-30', window)).toBe(false)
    expect(historyDayVisible(null, window)).toBe(false)
  })

  it('keeps the previous history behavior for accounts with unlimited or unavailable access', () => {
    for (const access of [undefined, { historyDays: null }, { historyDays: '30' }]) {
      const window = planHistoryWindow(access, '2027-01-12')
      expect(window).toBeNull()
      expect(historyDayVisible('2025-06-01', window)).toBe(true)
    }
  })

  it('projects dated entries and legacy workouts without rewriting stored history', () => {
    const visible = '2026-12-14', hidden = '2026-12-13'
    const legacy = { start: new Date(visible + 'T12:00:00').getTime() }
    const state = {
      workouts: [{ d: hidden }, { d: visible }, legacy],
      bodyweight: [{ d: visible }, { d: hidden }],
      activities: { old: { d: hidden }, recent: { d: visible } },
      recoverySessions: { old: { d: hidden }, recent: { d: visible } },
      dayNotes: { [visible]: { text: 'recent' }, [hidden]: { text: 'old' } },
      routines: [{ id: 'keep' }], active: { id: 'restorable' },
    }
    const window = planHistoryWindow({ historyDays: 30 }, '2027-01-12')
    const projected = planHistoryState(state, window)
    expect(projected.workouts).toEqual([state.workouts[1], legacy])
    expect(projected.bodyweight).toEqual([state.bodyweight[0]])
    expect(Object.keys(projected.activities)).toEqual(['recent'])
    expect(Object.keys(projected.recoverySessions)).toEqual(['recent'])
    expect(Object.keys(projected.dayNotes)).toEqual([visible])
    expect(projected.routines).toBe(state.routines)
    expect(projected.active).toBe(state.active)
    expect(planHistoryState(state, null)).toBe(state)
    expect(state.workouts).toHaveLength(3)
  })

  it('offers only records from a reported date or matching sync ID, including legacy records', () => {
    const affected = { id: 'affected', d: '2026-07-22' }
    const old = { id: 'old', d: '2026-07-23' }
    const legacy = { d: 'invalid', start: 1700000000000 }
    const workouts = [affected, old, legacy]
    expect(workoutsWithAccessIssue(workouts, null)).toEqual([])
    expect(workoutsWithAccessIssue(workouts, { code: 'workout-daily-limit', dates: [affected.d] })).toEqual([affected])
    expect(workoutsWithAccessIssue(workouts, { code: 'workout-date-invalid', workoutIds: ['invalid|1700000000000'] })).toEqual([legacy])
    expect(workoutsWithAccessIssue(workouts, { code: 'workout-date-invalid', workoutIds: ['unknown'] })).toEqual([legacy])
    expect(workoutsWithAccessIssue(workouts, { code: 'workout-daily-limit', dates: [] })).toEqual([])
  })

  it('uses the rejected workout IDs for each date without exposing nearby synced workouts', () => {
    const first = '2026-07-22', second = '2026-07-23'
    const retained = workout(7, first, '0426')
    const edited = workout('edited', second, '0251')
    const synced = [workout('7', first, '0426'), workout('synced', second, '0251'),
      { ...workout('undated', undefined, '0426'), start: new Date(first + 'T12:00:00').getTime() }]
    const issue = quotaIssue([
      { date: first, addedExerciseIds: ['0426'], workoutIds: [7] },
      { date: second, addedExerciseIds: ['0251'], workoutIds: ['edited'] },
    ])
    expect(workoutsWithAccessIssue([...synced, retained, edited], issue)).toEqual([retained, edited])
    expect(workoutsWithAccessIssue([...synced, { ...retained, d: second }, edited], issue)).toEqual([edited])
  })

  it('uses the added completed exercises from a server that predates exact workout IDs', () => {
    const day = '2026-07-22'
    const added = workout('local', day, '1019')
    const saved = [workout('other', day, '0047'),
      workout('warmup', day, '3841', { done: true, phase: 'warmup' }),
      workout('unchecked', day, '3841', { done: false })]
    expect(workoutsWithAccessIssue([...saved, added], quotaIssue([{ date: day, addedExerciseIds: ['3841'] }]))).toEqual([added])
  })
})
