import { describe, expect, it } from 'vitest'
import { buddyProgressMilestones, buddyProgressReport } from './buddy-progress-report.js'
import { planHistoryState, planHistoryWindow } from './plan-history-access.js'

const MINUTE = 60000
const workout = (d, minutes = 30) => {
  const start = Date.parse(d + 'T12:00:00Z')
  return { d, start, end: start + minutes * MINUTE }
}

describe('Buddy training milestones', () => {
  it.each([[0, 3], [1, 2], [6, 2]])('counts distinct weeks with week start %s', (weekStart, activeWeeks) => {
    const state = {
      weekStart,
      workouts: [workout('2026-11-21'), workout('2026-11-22'), workout('2026-11-22'),
        { d: '2026-12-02' }, workout('2026-12-05'), workout('2026-02-29'), null],
    }
    expect(buddyProgressMilestones(state, '2026-12-04')).toEqual({
      activeWeeks, durationMs: 90 * MINUTE, timedSessions: 3,
    })
  })

  it('uses the available history independently of the selected calendar period', () => {
    const today = '2026-12-04'
    const state = {
      workouts: [workout('2026-10-08', 90), workout('2026-11-04', 90),
        workout('2026-11-05', 270), workout('2026-11-16', 329), { d: '2026-11-25', start: 50, end: 20 },
        workout(today, 1), workout('2026-12-05', 90)],
    }
    const window = planHistoryWindow({ historyDays: 30 }, today)
    const accessible = planHistoryState(state, window)
    expect(buddyProgressMilestones(accessible, today)).toEqual({ activeWeeks: 4, durationMs: 600 * MINUTE, timedSessions: 3 })
    expect(buddyProgressMilestones(state, today)).toEqual({ activeWeeks: 5, durationMs: 780 * MINUTE, timedSessions: 5 })
    expect(buddyProgressMilestones(accessible, '2026-02-30')).toEqual({ activeWeeks: 0, durationMs: 0, timedSessions: 0 })
  })
})

describe('Buddy training report', () => {
  it('counts weeks by saved dates, with the profile start and two sessions on one active day', () => {
    const state = {
      weekStart: 0,
      workouts: [
        workout('2024-03-09'), workout('2024-03-10'), workout('2024-03-12', 40),
        workout('2024-03-06'), workout('2024-03-12', 15), workout('2024-03-16'),
        workout('2024-03-05', 60),
      ],
    }
    const report = buddyProgressReport(state, { today: '2024-03-12' })
    expect(report.range).toEqual({ from: '2024-03-10', to: '2024-03-16', through: '2024-03-12', status: 'current' })
    expect(report.totals).toEqual({ activeDays: 2, sessions: 3, durationMs: 85 * MINUTE, timedSessions: 3 })
    expect(report.days).toEqual([
      { iso: '2024-03-10', sessions: 1, durationMs: 30 * MINUTE, timedSessions: 1 },
      { iso: '2024-03-11', sessions: 0, durationMs: 0, timedSessions: 0 },
      { iso: '2024-03-12', sessions: 2, durationMs: 55 * MINUTE, timedSessions: 2 },
    ])
    expect(report.comparison.previous).toEqual({
      from: '2024-03-03', to: '2024-03-05', activeDays: 1, sessions: 1, durationMs: 60 * MINUTE, timedSessions: 1,
    })
  })

  it.each([
    [undefined, '2025-12-29', '2026-01-04'],
    [0, '2025-12-28', '2026-01-03'],
    [6, '2025-12-27', '2026-01-02'],
  ])('finds the week boundary across years with week start %s', (weekStart, from, to) => {
    const state = { weekStart, workouts: [{ ...workout('2026-01-05'), d: '2025-12-31' }] }
    const report = buddyProgressReport(state, { today: '2026-01-31', anchor: '2026-01-01' })
    expect(report.range).toEqual({ from, to, through: to, status: 'closed' })
    expect(report.days).toHaveLength(7)
    expect(report.days.find(day => day.iso === '2025-12-31')).toMatchObject({ sessions: 1, durationMs: 30 * MINUTE })
  })

  it('shows a closed leap month and compares the same number of days from the preceding month', () => {
    const report = buddyProgressReport({
      workouts: [workout('2024-01-29'), workout('2024-01-30'), workout('2024-02-29'), workout('2024-03-01')],
    }, { period: 'month', today: '2024-03-10', anchor: '2024-02-25' })
    expect(report.range).toEqual({ from: '2024-02-01', to: '2024-02-29', through: '2024-02-29', status: 'closed' })
    expect(report.days).toHaveLength(29)
    expect(report.totals.sessions).toBe(1)
    expect(report.comparison.days).toBe(29)
    expect(report.comparison.previous).toMatchObject({ from: '2024-01-01', to: '2024-01-29', sessions: 1 })
  })

  it('keeps the longer month totals while comparing only days present in both months', () => {
    const report = buddyProgressReport({
      workouts: [workout('2026-02-28'), workout('2026-03-28'), workout('2026-03-30'), workout('2026-03-31')],
    }, { period: 'month', today: '2026-03-31' })
    expect(report.range.status).toBe('current')
    expect(report.totals.sessions).toBe(3)
    expect(report.comparison.days).toBe(28)
    expect(report.comparison.current).toMatchObject({ from: '2026-03-01', to: '2026-03-28', sessions: 1 })
    expect(report.comparison.previous).toMatchObject({ from: '2026-02-01', to: '2026-02-28', sessions: 1 })
  })

  it('limits both an in-progress month and its previous comparison to elapsed days', () => {
    const report = buddyProgressReport({
      workouts: [workout('2025-12-05'), workout('2025-12-06'), workout('2026-01-05'), workout('2026-01-06')],
    }, { period: 'month', today: '2026-01-05' })
    expect(report.range).toEqual({ from: '2026-01-01', to: '2026-01-31', through: '2026-01-05', status: 'current' })
    expect(report.days).toHaveLength(5)
    expect(report.totals.sessions).toBe(1)
    expect(report.comparison.previous).toMatchObject({ from: '2025-12-01', to: '2025-12-05', sessions: 1 })
  })

  it('counts dated old records with unknown time and only adds time from usable timestamps', () => {
    const state = {
      workouts: [
        { d: '2026-12-07', durationMs: 90 * MINUTE },
        { d: '2026-12-07', start: 800, end: 100 },
        { d: '2026-12-08', start: 100, end: 100 },
        { d: '2026-12-09', start: '-1e300', end: '1e300' },
        { d: '2026-12-10', start: '100', end: '45100' },
        { d: '2026-12-10', start: 100, end: 15200 },
        { ...workout('2026-12-10'), d: '2026-12-32' },
        { ...workout('2026-12-11'), d: undefined },
        null,
      ],
    }
    const report = buddyProgressReport(state, { today: '2026-12-12' })
    expect(report.totals).toEqual({ activeDays: 4, sessions: 6, durationMs: 60100, timedSessions: 2 })
  })

  it('returns an empty period and refreshes from history after edits, removals and late sync', () => {
    const options = { period: 'month', today: '2026-12-12' }
    expect(buddyProgressReport({ workouts: {} }, options).totals).toEqual({
      activeDays: 0, sessions: 0, durationMs: 0, timedSessions: 0,
    })
    const state = { workouts: [workout('2026-12-10')] }
    expect(buddyProgressReport(state, options).totals.sessions).toBe(1)
    state.workouts.push(workout('2026-12-01'))
    expect(buddyProgressReport(state, options).totals.sessions).toBe(2)
    state.workouts[0].d = '2026-11-30'
    expect(buddyProgressReport(state, options).days.find(day => day.iso === '2026-12-10').sessions).toBe(0)
    state.workouts.splice(1)
    expect(buddyProgressReport(state, options).totals.sessions).toBe(0)
  })

  it.each([
    { today: '2026-02-29' },
    { today: '2026-03-01', anchor: '2026-02-29' },
    { today: '2026-03-01', anchor: '2026-03-02' },
    { period: 'month', today: '2026-03-01', anchor: '2026-04-01' },
    { period: 'year', today: '2026-03-01' },
    { today: null },
  ])('rejects an invalid or wholly future period %j', options => {
    expect(buddyProgressReport({}, options)).toBeNull()
  })
})
