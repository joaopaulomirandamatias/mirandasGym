// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addToRoutineSheet, exConfigSheet, exerciseDetailSheet, exercisePicker, swapActiveWorkoutToBackup, workoutDetailSheet } from './sheets.jsx'
import History from './views/History.jsx'
import { EXIDX } from './lib/exercises.js'
import { pickableExercises } from './lib/plan-exercise-access.js'
import { todayISO } from './lib/format.js'
import { addDays } from './lib/recap-period.ts'
import { DEF, useStore } from './store/useStore.js'
import { useUI } from './store/useUI.js'

const free = { userId: 'pilot', tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30 }
const allowed = EXIDX['1197']
const excluded = EXIDX['5965']
const mounts = []
const button = (host, text) => [...host.querySelectorAll('button')].find(element => element.textContent.trim() === text)

function render(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounts.push(root)
  act(() => root.render(element))
  return host
}

function renderSheet() {
  const sheet = useUI.getState().sheets.at(-1)
  return render(sheet.render(() => useUI.getState().closeSheet(sheet.id)))
}

function workout(id, d, name) {
  const start = new Date(d + 'T09:00:00').getTime()
  return { id, d, name, start, end: start + 1800000, entries: [], prs: [] }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useUI.setState({ sheets: [], toastMsg: '' })
  useStore.setState({ S: structuredClone(DEF), user: { id: 'pilot' }, config: { appAccess: free }, storedAppAccess: null, sync: {} })
})

afterEach(() => {
  act(() => mounts.splice(0).forEach(root => root.unmount()))
  document.body.replaceChildren()
})

describe('plan access in selectors and history', () => {
  it('filters the custom row, favourites, and backups while a legacy eligible backup still selects the canonical exercise', () => {
    const pick = vi.fn()
    useStore.setState(({ S }) => ({ S: { ...S, favEx: [excluded.id], customEx: [{ id: 'ownTest', custom: true, n: 'My secret exercise' }] } }))
    exercisePicker(pick, { backups: [excluded.id, '0787', allowed.id] })
    const host = renderSheet()
    expect(host.querySelector('.ex-new')).toBeNull()
    expect(host.textContent).not.toContain(excluded.n)
    expect(host.textContent).not.toContain('My secret exercise')
    const firstItem = host.querySelector('.list .item')
    expect(firstItem.querySelector('.tt').textContent.toLowerCase()).toBe(allowed.n.toLowerCase())
    expect(firstItem.nextElementSibling).toBeNull()
    act(() => firstItem.querySelector('.iconbtn.chev').click())
    expect(pick).toHaveBeenCalledWith(allowed, true)
  })

  it('restores the full picker after changing accounts and keeps old exercise details readable', () => {
    const close = addToRoutineSheet(excluded)
    expect(close).toBeUndefined()
    expect(useUI.getState().sheets).toHaveLength(0)
    exerciseDetailSheet(excluded)
    const detail = renderSheet()
    expect(detail.textContent.toLowerCase()).toContain(excluded.n.toLowerCase())
    expect(detail.textContent).not.toContain('Add to my plan')
    exercisePicker(vi.fn())
    const picker = renderSheet()
    expect(picker.querySelector('.ex-new')).toBeNull()
    act(() => useStore.setState({ user: { id: 'someone-else' } }))
    expect(picker.querySelector('.ex-new')).not.toBeNull()
  })

  it('keeps saved reserves viewable and suggests new reserves only from the basic catalogue', () => {
    const save = vi.fn()
    exConfigSheet(EXIDX['0025'], { sets: 3, reps: 8, weight: 60, mode: 'reps', subs: [excluded.id] }, save,
      null, null, null, null, undefined, { backups: true })
    const host = renderSheet()
    const row = [...host.querySelectorAll('.lrow')].find(element => element.querySelector('.lrow-t')?.textContent === 'Backups')
    act(() => row.click())
    const sheet = renderSheet()
    expect(sheet.querySelector('.backup-open .lrow-t').textContent.toLowerCase()).toBe(excluded.n.toLowerCase())
    const names = new Set(pickableExercises(useStore.getState().S, free).map(exercise => exercise.n.toLowerCase()))
    const suggestions = [...sheet.querySelectorAll('.backup-suggest .lrow-t')]
    expect(suggestions.length).toBeGreaterThan(0)
    expect(suggestions.every(element => names.has(element.textContent.toLowerCase()))).toBe(true)
    act(() => button(host, 'Save').click())
    expect(save.mock.calls[0][0].subs).toEqual([excluded.id])
  })

  it('blocks a direct swap and a swap confirmed after a downgrade, keeping the existing exercise', () => {
    const slot = { id: '0025', sets: 3, reps: 8, weight: 60, mode: 'reps', subs: [excluded.id, '0047'] }
    const original = { id: slot.id, target: slot, sets: [{ w: 60, r: 8, done: true }] }
    act(() => useStore.setState(({ S }) => ({ S: { ...S, active: { id: 'workout', start: Date.now(), cur: 0, entries: [original] } } })))
    swapActiveWorkoutToBackup(0, excluded.id)
    expect(useStore.getState().S.active.entries).toEqual([original])
    expect(useUI.getState().sheets).toHaveLength(0)
    act(() => useStore.setState({ config: null }))
    swapActiveWorkoutToBackup(0, excluded.id)
    const confirmation = renderSheet()
    act(() => useStore.setState({ config: { appAccess: free } }))
    act(() => button(confirmation, 'Continue').click())
    expect(useStore.getState().S.active.entries).toEqual([original])
    swapActiveWorkoutToBackup(0, '0047')
    const allowedConfirmation = renderSheet()
    act(() => button(allowedConfirmation, 'Continue').click())
    expect(useStore.getState().S.active.entries.map(entry => entry.id)).toEqual([slot.id, '0047'])
  })

  it('opens only the old workout named by the sync error and hides earlier workouts until the plan allows them', () => {
    const recent = workout('recent', todayISO(), 'Recent session')
    const affected = workout('affected', addDays(todayISO(), -35), 'Session requiring repair')
    const hidden = workout('hidden', addDays(todayISO(), -45), 'Other old session')
    useStore.setState(({ S }) => ({
      S: { ...S, workouts: [hidden, affected, recent] },
      sync: { workoutAccessIssue: { code: 'workout-daily-limit', dates: [affected.d], workoutIds: [] } },
    }))
    const host = render(<MemoryRouter><History /></MemoryRouter>)
    const pending = host.querySelector('[aria-labelledby="workouts-to-review"]')
    expect(pending.textContent).toContain('Session requiring repair')
    expect(host.textContent).toContain('Recent session')
    expect(host.textContent).not.toContain('Other old session')
    act(() => pending.querySelector('.item').click())
    expect(renderSheet().textContent).toContain('Edit workout')
    workoutDetailSheet(hidden, { syncRepair: true })
    expect(renderSheet().textContent).not.toContain('Edit workout')
    act(() => useStore.setState({ sync: {}, config: { appAccess: { ...free, tier: 'essential', exerciseCatalog: 'full', historyDays: null, expiresAt: Date.now() + 10000 } } }))
    expect(host.querySelector('[aria-labelledby="workouts-to-review"]')).toBeNull()
    expect(host.textContent).toContain('Other old session')
    expect(useStore.getState().S.workouts).toHaveLength(3)
  })
})
