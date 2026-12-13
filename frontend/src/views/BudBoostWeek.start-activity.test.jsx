// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setLang } from '../lib/i18n.js'
import { DEF, useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { startFlow } from '../sheets.jsx'
import BudBoostWeek from './BudBoostWeek.jsx'

const record = vi.hoisted(() => vi.fn())
vi.mock('../lib/buddy-summary-activity.js', () => ({ recordBuddySummaryActivity: record }))

const accountId = 'buddy-start-test'
const thursdayWorkout = {
  id: 'thursday', d: '2026-12-03', start: 1, routineIds: ['pull'],
  entries: [{ id: '0027', rid: 'pull', sets: [{ done: true, w: 40, r: 10 }] }],
}
const active = () => useStore.getState().S.active
let host, modal, root, modalRoot

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date(2026, 11, 4, 10))
  record.mockReset()
  await setLang('en')
  host = document.body.appendChild(document.createElement('div'))
  modal = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  modalRoot = createRoot(modal)
  useUI.setState({ sheets: [] })
})

afterEach(() => {
  act(() => { root.unmount(); modalRoot.unmount() })
  host.remove()
  modal.remove()
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function renderCentral(options = {}, account = {}) {
  const S = {
    ...structuredClone(DEF), weighIn: false,
    routines: [
      { id: 'push', name: 'Push', ex: [{ id: '0025', sets: 3, reps: 8 }] },
      { id: 'pull', name: 'Pull', ex: [{ id: '0027' }, { id: '0029' }] },
    ],
    week: { 5: ['push'] }, ...options,
  }
  useStore.setState({ S, user: { id: accountId }, config: null, sync: {}, ready: true, tourSandbox: false, ...account })
  await act(async () => root.render(<MemoryRouter initialEntries={['/central']}>
    <Routes>
      <Route path="/central" element={<BudBoostWeek />} />
      <Route path="/workout" element={<h1>Workout route</h1>} />
      <Route path="/plan" element={<h1>Plan route</h1>} />
    </Routes>
  </MemoryRouter>))
}

function topSheet() {
  const sheet = useUI.getState().sheets.at(-1)
  expect(sheet).toBeDefined()
  act(() => modalRoot.render(sheet.render(() => useUI.getState().closeSheet(sheet.id))))
  return sheet
}

function click(container, label) {
  const control = [...container.querySelectorAll('button, [role="button"]')].find(node =>
    node.textContent.trim() === label || node.getAttribute('aria-label') === label ||
    node.querySelector('.tt, .lrow-t')?.textContent === label)
  expect(control).toBeDefined()
  act(() => control.click())
}

const expectRecorded = () => expect(record).toHaveBeenCalledExactlyOnceWith('next-workout-start', accountId)

it('records after a new planned workout has actually entered the active store', async () => {
  await renderCentral()
  record.mockImplementation(() => expect(active()?.routineIds).toEqual(['push']))
  click(host, 'Start today’s workout')
  expectRecorded()
})

it('waits for the accepted future preview, daily form and weigh-in before recording', async () => {
  await renderCentral({ week: { 6: ['push'] }, dailyForm: true, weighIn: true })
  click(host, 'Preview suggested workout')
  topSheet()
  click(modal, 'Start Push')
  topSheet()
  click(modal, 'Skip for today')
  topSheet()
  expect(active()).toBeNull()
  expect(record).not.toHaveBeenCalled()
  click(modal, 'Start without weighing in')
  expect(active()?.routineIds).toEqual(['push'])
  expectRecorded()
})

it.each([
  ['Start with the 1 exercise you didn’t get to', ['0029', '0025']],
  ['Just today’s plan', ['0025']],
])('attributes the leftovers choice %s only once the workout starts', async (label, entries) => {
  await renderCentral({ workouts: [thursdayWorkout], previewStart: true })
  click(host, 'Start today’s workout')
  topSheet()
  expect(record).not.toHaveBeenCalled()
  click(modal, label)
  if (label === 'Just today’s plan') {
    topSheet()
    expect(record).not.toHaveBeenCalled()
    click(modal, 'Start Push')
  }
  expect(active()?.entries.map(entry => entry.id)).toEqual(entries)
  expectRecorded()
})

it('leaves a canceled preview and a separate workout start uncounted', async () => {
  await renderCentral({ previewStart: true })
  click(host, 'Start today’s workout')
  const sheet = topSheet()
  act(() => useUI.getState().closeSheet(sheet.id))
  expect(active()).toBeNull()
  act(() => startFlow(['pull']))
  expect(active()?.routineIds).toEqual(['pull'])
  expect(record).not.toHaveBeenCalled()
})

it('does not attribute a workout selected from Choose a different workout', async () => {
  await renderCentral({ previewStart: true })
  click(host, 'Start today’s workout')
  topSheet()
  click(modal, 'Choose a different workout')
  topSheet()
  click(modal, 'Pull')
  topSheet()
  click(modal, 'Start Pull')
  expect(active()?.routineIds).toEqual(['pull'])
  expect(record).not.toHaveBeenCalled()
})

it.each(['other-test-account', accountId])('does not record after signing in again with a start modal open (%s)', async id => {
  await renderCentral({ weighIn: true })
  click(host, 'Start today’s workout')
  topSheet()
  act(() => useStore.setState({ user: null }))
  act(() => useStore.setState({ user: { id } }))
  click(modal, 'Start without weighing in')
  expect(record).not.toHaveBeenCalled()
})

it.each([{ user: null }, { ready: false }, { tourSandbox: true }, { sync: { held: true } }, { sync: { auth: true } }])('does not record without a ready, real account (%j)', async account => {
  await renderCentral({}, account)
  click(host, 'Start today’s workout')
  expect(active()?.routineIds).toEqual(['push'])
  expect(record).not.toHaveBeenCalled()
})

it('does not record resuming a workout or opening the plan from the Central', async () => {
  await renderCentral({ active: { id: 'already-active', name: 'Push' } })
  click(host, 'Resume workout')
  expect(host.textContent).toContain('Workout route')
  expect(active()?.id).toBe('already-active')
  expect(record).not.toHaveBeenCalled()
  act(() => root.unmount())
  root = createRoot(host)
  await renderCentral({ routines: [], week: {} })
  click(host, 'Open my plan')
  expect(host.textContent).toContain('Plan route')
  expect(record).not.toHaveBeenCalled()
})
