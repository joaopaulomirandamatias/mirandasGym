import { describe, expect, it } from 'vitest'
import { buddyReturnDay, buddyReturnPreference } from './buddy-return.js'
import { mergeStates, stampChange } from './sync-merge.js'

const today = '2026-12-04'
const oldDay = '2026-11-20'
const workout = (d, sets = [{ done: true }]) => ({ id: d, d, entries: [{ id: '0025', sets }] })
const state = { workouts: [workout(oldDay)], routines: [] }

describe('Buddy return suggestion', () => {
  it('waits 14 calendar days and stays hidden while a session is active or before a first workout', () => {
    expect(buddyReturnDay(state, '2026-12-03')).toBeNull()
    expect(buddyReturnDay(state, today)).toBe(oldDay)
    expect(buddyReturnDay({ ...state, active: { id: 'in-progress' } }, today)).toBeNull()
    expect(buddyReturnDay({ workouts: [] }, today)).toBeNull()
  })

  it('uses a legacy start timestamp and ignores future, invalid and uncompleted entries', () => {
    const legacy = { ...workout(undefined), start: new Date(`${oldDay}T12:00:00`).getTime() }
    const workouts = [null, workout(today, [{ done: false }, null]), workout('2026-02-30'),
      workout('2026-12-05'), workout('2026-12-03', []), legacy]
    expect(buddyReturnDay({ workouts }, today)).toBe(oldDay)
    expect(buddyReturnDay({ workouts: [...workouts, workout(today)] }, today)).toBeNull()
  })

  it.each([[7, '2026-12-11'], [14, '2026-12-18']])('snoozes for %i days starting from the current day', (delay, until) => {
    const buddyReturn = buddyReturnPreference(state, today, oldDay, delay)
    expect(buddyReturn).toEqual({ lastDay: oldDay, until })
    expect(buddyReturnDay({ ...state, buddyReturn }, today)).toBeNull()
    expect(buddyReturnDay({ ...state, buddyReturn }, until)).toBe(oldDay)
  })

  it('hides just the current break and rejects a menu opened for a changed history', () => {
    const buddyReturn = buddyReturnPreference(state, today, oldDay, null)
    const hidden = { ...state, buddyReturn }
    expect(buddyReturnDay(hidden, '2027-01-01')).toBeNull()
    const resumed = { ...hidden, workouts: [...state.workouts, workout(today)] }
    expect(buddyReturnPreference(resumed, today, oldDay, 7)).toBeNull()
    expect(buddyReturnDay(resumed, '2026-12-18')).toBe(today)
    expect(buddyReturnPreference(state, today, oldDay, 1)).toBeNull()
    expect(buddyReturnDay({ ...state, buddyReturn: { lastDay: oldDay, until: '9999-99-99' } }, today)).toBe(oldDay)
  })

  it('merges the preference as one choice alongside newer changes to the plan', () => {
    const buddyReturn = buddyReturnPreference(state, today, oldDay, 7)
    const phone = { ...state, buddyReturn }
    phone._ts = stampChange(state, phone, 100)
    const web = { ...state, dayPlan: { [today]: 'rest' } }
    web._ts = stampChange(state, web, 200)
    const merged = mergeStates(phone, web)
    expect(merged.buddyReturn).toEqual(buddyReturn)
    expect(merged.dayPlan).toEqual(web.dayPlan)
    expect(buddyReturnDay(merged, today)).toBeNull()
  })
})
