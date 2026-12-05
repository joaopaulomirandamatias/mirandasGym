// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { weekOverview } from './BudBoostWeek.jsx'

const routines = [
  { id: 'A', name: 'A', ex: [{ id: '0025', sets: 3 }] },
  { id: 'B', name: 'B', ex: [{ id: '0025', sets: 3 }] },
  { id: 'draft', name: 'Draft', ex: [] },
]
const today = '2026-12-04'
const plan = extra => ({
  routines, workouts: [], dayPlan: {}, week: { 5: ['A', 'B'], 6: ['draft'], 0: ['B'] },
  weekStart: 1, ...extra,
})

describe('BudBoost weekly overview', () => {
  it('counts only the selected week and opens the unfinished part of today’s plan', () => {
    const result = weekOverview(plan({ workouts: [
      { id: 'old', routineIds: ['B'], d: '2026-11-29' },
      { id: 'done', routineIds: ['A'], d: today },
    ] }), today)
    expect(result.sessions).toBe(1)
    expect(result.next).toMatchObject({ iso: today, routines: [routines[1]] })
    expect(result.progress.left).toBeGreaterThan(0)
  })

  it('skips an empty routine and shows the next day after today is completed', () => {
    const result = weekOverview(plan({ workouts: [{ id: 'done', routineIds: ['A', 'B'], d: today }] }), today)
    expect(result.next).toMatchObject({ iso: '2026-12-06', routines: [routines[1]] })
  })
})
