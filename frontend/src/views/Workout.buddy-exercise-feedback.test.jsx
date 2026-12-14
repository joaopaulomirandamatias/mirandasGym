// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Workout from './Workout.jsx'
import { useStore, DEF } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'

vi.mock('../lib/brand.js', async importOriginal => ({
  ...await importOriginal(), BUD_BRANDING: true,
}))
vi.mock('../lib/sound.js', () => ({ prepareAudio: vi.fn(), beep: vi.fn(), vibrate: vi.fn(), alertBuzz: vi.fn(), unlock: vi.fn(), restOver: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: vi.fn(() => Promise.resolve({})) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const BENCH = '0025'
const ROW = '0193'
const CARDIO = '0361'
const clone = value => JSON.parse(JSON.stringify(value))
const set = (r, done = true, extra) => ({ r, w: 20, done, ...extra })
const makeEntry = (id, sets, rest) => ({ id, target: { mode: 'reps' }, sets, ...rest })
const summaries = container => [...container.querySelectorAll('.buddy-exercise-summary')].map(node => node.textContent)
let root, container

beforeEach(() => { useUI.setState({ sheets: [], toastMsg: '', timer: null, work: null }) })
afterEach(() => {
  if (root) act(() => root.unmount())
  container?.remove()
  root = container = null
})

function mount(entries, { cur = 0, workoutView = 'list', collapseCompleted = false } = {}) {
  const S = clone(DEF)
  S.workouts = [{ id: 'old', d: '2026-11-29', start: new Date('2026-11-29T17:00:00').getTime(), name: 'Antes',
    entries: [makeEntry(BENCH, [set(8)])],
  }]
  S.active = { id: 'new', d: '2026-12-12', start: Date.now(), cur, workoutView, collapseCompleted, entries }
  useStore.setState({ S, user: null })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(<MemoryRouter><Workout /></MemoryRouter>))
}

function changeRow(index, rowIndex, patch) {
  act(() => useStore.getState().update(state => Object.assign(state.active.entries[index].sets[rowIndex], patch)))
}

describe('Buddy feedback during workout', () => {
  it('updates in a folded unit and disappears when an exercise is reopened for work', () => {
    mount([makeEntry(BENCH, [set(4, true, { phase: 'warmup' }), set(9)]), makeEntry(ROW, [set(8, false)])],
      { cur: 1, collapseCompleted: true })
    const folded = container.querySelector('.wl-summary')
    expect(folded.textContent).toContain('1 set · 9 reps')
    expect(folded.textContent).toContain('1 more rep than last time')
    changeRow(0, 1, { r: 8 })
    expect(summaries(container)).toEqual([expect.stringContaining('1 set · 8 reps')])
    changeRow(0, 1, { done: false })
    expect(summaries(container)).toEqual([])
  })

  it('shows individual results while a superset partner still has work to do', () => {
    mount([
      makeEntry(BENCH, [set(9)], { sg: 'pair' }),
      makeEntry(ROW, [set(8, false)], { sg: 'pair' }),
    ], { workoutView: 'compact' })
    const partnerBlocks = container.querySelectorAll('.ss-ex')
    expect(partnerBlocks).toHaveLength(2)
    expect(summaries(partnerBlocks[0])).toEqual([expect.stringContaining('1 set · 9 reps')])
    expect(summaries(partnerBlocks[1])).toEqual([])
    changeRow(1, 0, { done: true })
    expect(summaries(container)).toHaveLength(2)
  })

  it('shows completed cardio distance without a duration and removes it when the set is unchecked', async () => {
    mount([
      makeEntry(CARDIO, [{ km: 2.5, done: false }], { target: { mode: 'cardio' } }),
      makeEntry(BENCH, [set(8, false)]),
    ])
    const tick = () => container.querySelector('[data-tour="tick"]')
    expect(summaries(container)).toEqual([])

    await act(async () => tick().click())
    const cardio = useStore.getState().S.active.entries[0].sets[0]
    expect(cardio).toMatchObject({ km: 2.5, done: true })
    expect(cardio.min).toBeUndefined()
    expect(summaries(container)).toEqual([expect.stringContaining('1 set · 2.5 km')])
    expect(container.querySelector('.buddy-exercise-summary-comparison')).toBeNull()

    await act(async () => tick().click())
    expect(useStore.getState().S.active.entries[0].sets[0].done).toBe(false)
    expect(summaries(container)).toEqual([])
  })

  it.each(['cards', 'focus'])('retains a completed exercise after moving in %s view', workoutView => {
    mount([
      makeEntry(CARDIO, [{ min: 15, km: 2.5, done: true, at: 1 }], { target: { mode: 'cardio' } }),
      makeEntry(BENCH, [set(8, false)]),
    ], { cur: 1, workoutView })
    expect(summaries(container)).toEqual([expect.stringContaining('15 min · 2.5 km')])
    changeRow(0, 0, { done: false })
    expect(summaries(container)).toEqual([])
  })
})
