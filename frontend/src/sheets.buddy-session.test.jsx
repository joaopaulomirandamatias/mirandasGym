// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { finishWorkoutSheet } from './sheets.jsx'
import { DEF, useStore } from './store/useStore.js'
import { useUI } from './store/useUI.js'
import { makeSideSet } from './lib/workout-model.js'

const branding = vi.hoisted(() => ({ budBoost: true }))
vi.mock('./lib/brand.js', async importOriginal => ({
  ...await importOriginal(),
  get BUD_BRANDING() { return branding.budBoost },
}))

const roots = []
const minute = 60_000
const set = (done, fields = {}) => ({ w: 40, r: 8, done, ...fields })
const entry = (id, sets) => ({ id, sets })
const getRecap = host => host.querySelector('[data-buddy-session-recap]')
const recapValue = (host, label) => [...getRecap(host).querySelectorAll('dl dt')]
  .find(term => term.textContent === label)?.nextElementSibling?.textContent

function install(entries, { workouts = [], start = Date.now() - 20 * minute } = {}) {
  const state = JSON.parse(JSON.stringify(DEF))
  state.workouts = workouts
  state.active = { id: 'buddy-finish', d: '2026-12-12', name: 'Routine', start, entries }
  useStore.setState({ S: state, user: null, config: { buddy: { enabled: false } } })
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

function confirmSave(host) {
  const save = [...host.querySelectorAll('.menu-item')].find(item => item.textContent === 'Finish and save')
  act(() => save.click())
  return renderTopSheet()
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  branding.budBoost = true
  vi.useFakeTimers({ now: new Date(2026, 11, 12, 18) })
  localStorage.clear()
  useUI.setState({ sheets: [], timer: null, work: null })
})

afterEach(() => {
  act(() => { roots.splice(0).forEach(root => root.unmount()) })
  document.body.innerHTML = ''
  vi.restoreAllMocks()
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

  const summary = confirmSave(host)
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(recapValue(summary, 'Exercises')).toBe('1')
  expect(recapValue(summary, 'Sets')).toBe('3 sets · 2 work')
  expect(recapValue(summary, 'Duration')).toBe('20 min')
  expect(summary.querySelector('.fin-actions').textContent).toContain('Share')
})

it('summarizes the data saved offline with Buddy AI disabled, including records from previous sessions', () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  const start = Date.now() - 90 * minute
  const previousStart = Date.parse('2026-12-08T12:00:00Z')
  install([
    entry('0025', [set(true, { w: 80, r: 5, at: start + 10 * minute })]),
    entry('0025', [set(true, { w: 50, r: 5, at: start + 26 * minute })]),
    entry('0030', [set(true, { w: 40, r: 8, at: start + 39 * minute })]),
    entry('0019', [set(true, { phase: 'warmup', w: 100, at: start + 4 * minute })]),
    entry('0012', [set(false, { w: 120, at: Date.now() - minute })]),
  ], {
    start,
    workouts: [{
      id: 'previous', d: '2026-12-08', start: previousStart, end: previousStart + 20 * minute,
      entries: [entry('0025', [set(true, { w: 70, r: 5 })]), entry('0030', [set(true, { w: 40, r: 4 })])],
    }],
  })
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(getRecap(host).querySelector('dl')).toBeNull()

  const summary = confirmSave(host)
  const saved = useStore.getState().S.workouts.at(-1)
  expect(useStore.getState().S.active).toBeNull()
  expect(saved).toMatchObject({ id: 'buddy-finish', start, end: start + 39 * minute, vol: 970, prs: ['0025'] })
  expect(JSON.parse(localStorage.getItem('gym_state_v1')).workouts.at(-1).id).toBe(saved.id)
  expect(summary.querySelector('h3').textContent).toBe('Workout complete!')
  expect(getRecap(summary).querySelector('img').src).toMatch(/^data:image\/webp;/)
  expect(recapValue(summary, 'Duration')).toBe('39 min')
  expect(recapValue(summary, 'Exercises')).toBe('2')
  expect(recapValue(summary, 'Sets')).toBe('4 sets · 3 work')
  expect(recapValue(summary, 'Volume')).toBe('970 kg')
  expect(recapValue(summary, 'PRs')).toBe('2')
  expect(getRecap(summary).textContent).toMatch(/New PR:\s*barbell bench press/i)
  expect(getRecap(summary).textContent).toMatch(/Best estimated 1RM:\s*barbell close-grip bench press/i)
})

it('leaves the existing save option available for a warm-up-only workout', () => {
  install([entry('0025', [set(true, { phase: 'warmup' })])])
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(getRecap(host)).toBeNull()
  const summary = confirmSave(host)
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(getRecap(summary)).toBeNull()
})

it('omits Buddy before and after saving an empty workout', () => {
  install([entry('0025', [set(false)])])
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(host.textContent).toContain('Nothing logged yet')
  expect(getRecap(host)).toBeNull()

  const summary = confirmSave(host)
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(summary.textContent).toContain('Workout complete!')
  expect(getRecap(summary)).toBeNull()
})

it('shows completed cardio distance without including its warm-up as cardio or showing lifting volume', () => {
  install([entry('2197', [
    { min: 5, km: 0.8, done: true, phase: 'warmup' },
    { km: 2.5, done: true },
    { min: 10, km: 1.5, done: false },
  ])])
  act(() => finishWorkoutSheet())
  const summary = confirmSave(renderTopSheet())

  expect(recapValue(summary, 'Exercises')).toBe('1')
  expect(recapValue(summary, 'Sets')).toBe('2 sets · 1 work')
  expect(recapValue(summary, 'Cardio')).toBe('2.5 km')
  expect(recapValue(summary, 'Volume')).toBeUndefined()
  expect(recapValue(summary, 'PRs')).toBeUndefined()
})

it('keeps the regular finish summary when BudBoost branding is off', () => {
  branding.budBoost = false
  install([entry('0025', [set(true)])])
  act(() => finishWorkoutSheet())
  const host = renderTopSheet()
  expect(getRecap(host)).toBeNull()

  const summary = confirmSave(host)
  expect(useStore.getState().S.workouts).toHaveLength(1)
  expect(summary.textContent).toContain('Workout complete!')
  expect(getRecap(summary)).toBeNull()
  expect([...summary.querySelectorAll('.tiles.fin .l')].map(label => label.textContent))
    .toEqual(['Duration', 'Volume', 'Sets', 'PRs'])
})
