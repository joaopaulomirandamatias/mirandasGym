// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { finishWorkoutNow, startBuiltSession } from './sheets.jsx'
import { DEF, useStore } from './store/useStore.js'
import { useUI } from './store/useUI.js'
import { todayISO } from './lib/format.js'
import { setNav } from './lib/nav.js'
import { autoGymHere } from './lib/gym-auto.js'

vi.mock('./lib/gym-auto.js', () => ({ autoGymHere: vi.fn() }))

const bench = { id: '0025', sets: 2, reps: 8, weight: 40, mode: 'reps' }
const name = 'Treino A · sessão adaptada'
const nav = vi.fn()
const state = () => useStore.getState().S
let root

function renderWeighIn() {
  const sheet = useUI.getState().sheets.at(-1)
  expect(sheet.locked).toBe(true)
  const host = document.createElement('div')
  root = createRoot(host)
  act(() => root.render(sheet.render(() => useUI.getState().closeSheet(sheet.id))))
  return host
}

function click(host, label) {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent.trim() === label)
  expect(button).toBeDefined()
  act(() => button.click())
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 13, 19) })
  vi.clearAllMocks()
  setNav(nav)
  useUI.setState({ sheets: [], timer: null, work: null })
  const S = structuredClone(DEF)
  S.weighIn = true
  S.routines = [
    { id: 'self', name: 'Treino A', ex: [{ ...bench, sets: 4, weight: 50 }] },
    { id: 'personal', name: 'Treino do Personal', ex: [{ ...bench, reps: 5, weight: 75 }] },
  ]
  S.sessionTargets = { assigned: { rid: 'personal', d: todayISO(), unit: 'kg', by: 'Personal', ex: [{ id: bench.id, rows: [{ w: 75, r: 5 }] }] } }
  useStore.setState({ S, user: null })
})

afterEach(() => {
  if (root) act(() => root.unmount())
  root = null
  setNav(() => {})
  vi.useRealTimers()
})

it.each(['Save & start workout', 'Start without weighing in'])('blocks a scope change while waiting for %s', label => {
  useStore.setState({ user: { id: 'preview-owner' } })
  const validate = vi.fn(() => useStore.getState().user?.id === 'preview-owner')
  act(() => startBuiltSession([bench], name, undefined, { fixed: true, validate }))
  expect(validate).not.toHaveBeenCalled()
  const host = renderWeighIn()

  const other = { ...state(), routines: [], sessionTargets: {} }
  act(() => useStore.setState({ S: other, user: { id: 'other-owner' } }))
  click(host, label)

  expect(validate).toHaveBeenCalledTimes(1)
  expect(state()).toBe(other)
  expect(state().active).toBeNull()
  expect(state().bodyweight).toEqual([])
  expect(useUI.getState().sheets).toEqual([])
  expect(nav).not.toHaveBeenCalled()
  expect(autoGymHere).not.toHaveBeenCalled()
})

it('checks even without a weigh-in and leaves the UI untouched on rejection', () => {
  useStore.setState({ S: { ...state(), weighIn: false } })
  const validate = vi.fn(() => false)
  const close = vi.fn()
  act(() => startBuiltSession([bench], name, close, { fixed: true, validate }))

  expect(validate).toHaveBeenCalledTimes(1)
  expect(state().active).toBeNull()
  expect(useUI.getState().sheets).toEqual([])
  expect(close).not.toHaveBeenCalled()
  expect(nav).not.toHaveBeenCalled()
  expect(autoGymHere).not.toHaveBeenCalled()
})

it('stays on the preview if the store refuses the authorized start', () => {
  useStore.setState({ S: { ...state(), weighIn: false } })
  const update = vi.spyOn(useStore.getState(), 'update').mockImplementation(() => {})
  const close = vi.fn()
  try {
    act(() => startBuiltSession([bench], name, close, { fixed: true, validate: () => true }))
    expect(update).toHaveBeenCalledTimes(1)
    expect(state().active).toBeNull()
    expect(close).not.toHaveBeenCalled()
    expect(nav).not.toHaveBeenCalled()
  } finally {
    update.mockRestore()
  }
})

it('saves an authorized weigh-in with the standalone workout and preserves the routine and Personal targets after finishing', () => {
  const { routines, sessionTargets } = structuredClone(state())
  const validate = vi.fn(() => {
    expect(state().active).toBeNull()
    expect(state().bodyweight).toEqual([])
    return true
  })
  act(() => startBuiltSession([bench], name, undefined, { fixed: true, validate }))
  click(renderWeighIn(), 'Save & start workout')

  expect(validate).toHaveBeenCalledTimes(1)
  expect(state().bodyweight).toMatchObject([{ d: todayISO(), w: 70 }])
  expect(state().active).toMatchObject({ name, bw: 70, routineIds: [], entries: [{ id: bench.id, noProg: true }] })
  expect(state().active.entries[0].sets.map(row => [row.w, row.r])).toEqual([[40, 8], [40, 8]])
  expect(nav).toHaveBeenCalledWith('/workout')
  expect(autoGymHere).not.toHaveBeenCalled()

  act(() => useStore.getState().update(S => {
    S.active.entries[0].sets.forEach(row => { row.done = true })
  }))
  act(() => finishWorkoutNow({ end: Date.now() + 60_000 }))
  expect(state().workouts[0]).toMatchObject({ name, routineIds: [], entries: [{ id: bench.id, noProg: true }] })
  expect(state().routines).toEqual(routines)
  expect(state().sessionTargets).toEqual(sessionTargets)
})

it('keeps saving the normal weigh-in for a built session without a guard', () => {
  act(() => startBuiltSession([bench], 'Treino avulso'))
  click(renderWeighIn(), 'Save & start workout')

  expect(state().bodyweight).toMatchObject([{ w: 70 }])
  expect(state().active).toMatchObject({ name: 'Treino avulso', bw: 70, routineIds: [] })
  expect(nav).toHaveBeenCalledWith('/workout')
  expect(autoGymHere).toHaveBeenCalledTimes(1)
})
