// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { finishWorkoutSheet } from './sheets.jsx'
import { DEF, useStore } from './store/useStore.js'
import { useUI } from './store/useUI.js'
import { makeSideSet } from './lib/workout-model.js'

vi.mock('./lib/brand.js', async importOriginal => ({
  ...await importOriginal(),
  BUD_BRANDING: true,
}))

const roots = []
const set = (done, fields = {}) => ({ w: 40, r: 8, done, ...fields })
const entry = (id, sets) => ({ id, sets })
const getRecap = host => host.querySelector('[data-buddy-session-recap]')

function install(entries) {
  const state = JSON.parse(JSON.stringify(DEF))
  state.active = { id: 'buddy-finish', d: '2026-12-12', name: 'Routine', start: Date.now() - 20 * 60_000, entries }
  useStore.setState({ S: state, user: null })
}

function renderTopSheet() {
  const sheet = useUI.getState().sheets.at(-1)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(sheet.render(() => useUI.getState().closeSheet(sheet.id))))
  return host
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ now: new Date(2026, 11, 12, 18) })
  localStorage.clear()
  useUI.setState({ sheets: [], timer: null, work: null })
})

afterEach(() => {
  act(() => { roots.splice(0).forEach(root => root.unmount()) })
  document.body.innerHTML = ''
  vi.useRealTimers()
})

it('updates the preview after a set changes, with repeated exercises counted once', () => {
  const sideSet = makeSideSet(set(true))
  sideSet.sides.L.done = true
  install([
    entry('0025', [set(true)]),
    entry('0025', [set(true)]),
    entry('0030', [sideSet]),
    entry('0019', [set(true, { phase: 'warmup' })]),
    entry('0012', [set(false)]),
  ])
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(getRecap(host).textContent).toBe('Buddy2 exercises · 4 sets · 3 work')
  expect(useStore.getState().S.workouts).toHaveLength(0)

  act(() => useStore.getState().update(state => {
    state.active.entries[2].sets[0].sides.L.done = false
  }))
  expect(getRecap(host).textContent).toBe('Buddy1 exercise · 3 sets · 2 work')

  const save = [...host.querySelectorAll('.menu-item')].find(item => item.textContent === 'Finish and save')
  act(() => save.click())
  const summary = renderTopSheet()
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(getRecap(summary).textContent).toBe('Buddy1 exercise')
  expect(summary.querySelector('.tiles.fin').textContent).toContain('20 min')
  expect(summary.querySelector('.fin-actions').textContent).toContain('Share')
})

it('leaves the existing save option available for a warm-up-only workout', () => {
  install([entry('0025', [set(true, { phase: 'warmup' })])])
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(getRecap(host)).toBeNull()
  const save = [...host.querySelectorAll('.menu-item')].find(item => item.textContent === 'Finish and save')
  act(() => save.click())
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(getRecap(renderTopSheet())).toBeNull()
})
