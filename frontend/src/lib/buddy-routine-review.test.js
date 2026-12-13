import { describe, expect, it } from 'vitest'
import { buddyRoutineReview } from './buddy-routine-review.js'

const routine = name => ({ id: name.toLowerCase(), name })
const state = (overrides = {}) => ({
  routines: ['Push', 'Pull', 'Core'].map(name => ({ ...routine(name), ex: [{ id: '0001' }] })),
  week: {}, dayPlan: {}, dayNotes: {}, workouts: [], ...overrides,
})
const log = (d, ...routineIds) => ({ d, routineIds })
const oldLog = (d, routineId) => ({ d, routineId })
const note = { tag: 'sick', _ts: 1 }
const noFixedPlan = { days: [], suggestion: null }

describe('Buddy routine review', () => {
  it('compares planned routines with same-day logs using the configured week boundary', () => {
    const S = state({
      weekStart: 0,
      week: { 0: ['push', 'core'], 1: ['push', 'pull'], 2: ['core'], 3: 'pull' },
      weekApart: { 1: true },
      dayPlan: { '2026-12-11': 'push', '2026-12-12': 'rest' },
      dayNotes: { '2026-12-09': note },
      workouts: [
        log('2026-12-06', 'push', 'core'), oldLog('2026-12-06', 'core'),
        oldLog('2026-12-07', 'push'), log('2026-12-08', 'pull'), log('2026-12-12'),
      ],
    })
    const before = structuredClone(S)
    const review = buddyRoutineReview(S, '2026-12-09')

    expect(review.days).toEqual([
      { iso: '2026-12-06', routines: ['Push', 'Core'].map(routine), logged: 2, status: 'done' },
      { iso: '2026-12-07', routines: ['Push', 'Pull'].map(routine), logged: 1, status: 'partial' },
      { iso: '2026-12-08', routines: [routine('Core')], logged: 1, status: 'open' },
      { iso: '2026-12-09', routines: [routine('Pull')], logged: 0, status: 'excused' },
      { iso: '2026-12-11', routines: [routine('Push')], logged: 0, status: 'planned' },
      { iso: '2026-12-12', routines: [], logged: 1, status: 'extra' },
    ])
    expect(S).toEqual(before)
  })

  it('keeps rest dates out of the review and respects the configured history window', () => {
    const S = state({
      week: { 1: ['push'], 3: ['pull'] },
      workouts: [oldLog('2026-12-07', 'push')],
    })
    expect(buddyRoutineReview(S, '2026-12-09', { historyDays: 2 })).toEqual({
      days: [{ iso: '2026-12-09', routines: [routine('Pull')], logged: 0, status: 'planned' }],
      suggestion: null,
    })
  })

  it('accepts a date-specific plan and rejects a free week, rotations and coach queues', () => {
    const today = '2026-12-09'
    expect(buddyRoutineReview(state({ workouts: [log(today)] }), today)).toEqual(noFixedPlan)
    expect(buddyRoutineReview(state({ week: { 3: 'push' }, scheduleMode: 'rotation' }), today)).toEqual(noFixedPlan)
    expect(buddyRoutineReview(state({ week: { 3: 'push' }, queue: { ids: ['push'], startsOn: today } }), today)).toEqual(noFixedPlan)
    expect(buddyRoutineReview(state({ dayPlan: { [today]: 'push' } }), today)).toEqual({
      days: [{ iso: today, routines: [routine('Push')], logged: 0, status: 'planned' }], suggestion: null,
    })
  })

  it('does not move combined or separated multi-routine days', () => {
    const S = state({ week: { 1: ['push', 'pull'], 2: ['push', 'core'] }, weekApart: { 2: true } })
    const review = buddyRoutineReview(S, '2026-12-09')
    expect(review.days.map(day => day.status)).toEqual(['open', 'open'])
    expect(review.suggestion).toBeNull()
  })

  it('counts only the routine trained in a modern combined workout', () => {
    const S = state({
      week: { 1: ['push', 'pull'] },
      workouts: [{ ...log('2026-12-07', 'push', 'pull'), entries: [{ rid: 'push', sets: [{ done: true, w: 30, r: 8 }] }] }],
    })
    expect(buddyRoutineReview(S, '2026-12-09').days[0].status).toBe('partial')
  })

  it('keeps a scheduled draft out of suggestions and preserves dates set aside for it', () => {
    const S = state({
      week: { 1: 'push', 2: 'draft', 3: 'draft' },
      routines: [...state().routines, routine('Draft')],
    })
    const review = buddyRoutineReview(S, '2026-12-09')
    expect(review.days.map(day => day.iso)).toEqual(['2026-12-07'])
    expect(review.suggestion).toMatchObject({ from: '2026-12-07', to: '2026-12-10', routineId: 'push' })
  })

  it('skips excused, already trained and already planned routines before choosing the latest remaining candidate', () => {
    const S = state({
      weekStart: 6,
      week: { 6: 'core', 0: 'core', 1: 'push', 2: 'pull', 5: 'pull' },
      dayNotes: { '2026-12-06': note },
      workouts: [oldLog('2026-12-08', 'push')],
    })
    const expected = { from: '2026-12-05', to: '2026-12-09', routineId: 'core', name: 'Core', occurrences: 0 }
    expect(buddyRoutineReview(S, '2026-12-09').suggestion).toEqual(expected)
    expect(buddyRoutineReview({ ...S, active: { id: 'active' } }, '2026-12-09').suggestion).toBeNull()
  })

  it('blocks targets with any date override, saved workout or excuse', () => {
    const S = state({
      week: { 1: 'push' },
      dayPlan: { '2026-12-09': 'stale-routine', '2026-12-10': 'rest' },
      dayNotes: { '2026-12-12': note },
      workouts: [log('2026-12-11')],
    })
    expect(buddyRoutineReview(S, '2026-12-09').suggestion).toEqual({
      from: '2026-12-07', to: '2026-12-13', routineId: 'push', name: 'Push', occurrences: 0,
    })
    expect(buddyRoutineReview({ ...S, dayPlan: { ...S.dayPlan, '2026-12-13': 'rest' } }, '2026-12-09').suggestion).toBeNull()
  })

  it('uses distinct dates in the four preceding weeks, with chronological tie-breaking and history access', () => {
    const S = state({
      week: { 3: 'pull' },
      workouts: [
        oldLog('2026-11-07', 'pull'),
        log('2026-11-14', 'pull'), oldLog('2026-11-21', 'pull'),
        log('2026-11-20', 'pull'), log('2026-11-20', 'pull'),
        log('2026-11-27', 'pull'), log('2026-11-27', 'pull'), log('2026-11-27', 'pull'),
        log('2026-12-05', 'pull'),
        log('2026-12-07', 'pull'),
      ],
    })
    const suggestion = { from: '2026-12-09', to: '2026-12-12', routineId: 'pull', name: 'Pull', occurrences: 3 }
    expect(buddyRoutineReview(S, '2026-12-10').suggestion).toEqual(suggestion)
    expect(buddyRoutineReview(S, '2026-12-10', { historyDays: 7 }).suggestion).toEqual({ ...suggestion, occurrences: 1 })
    expect(buddyRoutineReview(S, '2026-12-10', { historyDays: 3 }).suggestion).toEqual({ ...suggestion, to: '2026-12-10', occurrences: 0 })
    expect(buddyRoutineReview({ ...S, workouts: S.workouts.filter(workout => workout.d !== '2026-11-14') }, '2026-12-10').suggestion)
      .toEqual({ ...suggestion, to: '2026-12-11', occurrences: 2 })
  })
})
