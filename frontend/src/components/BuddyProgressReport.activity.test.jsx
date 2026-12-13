// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recordBuddySummaryActivity } from '../lib/buddy-summary-activity.js'
import { useStore } from '../store/useStore.js'
import BuddyProgressReport from './BuddyProgressReport.jsx'

vi.mock('../lib/buddy-summary-activity.js', () => ({ recordBuddySummaryActivity: vi.fn() }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  return { useStore: create(() => ({})) }
})

const profile = { workouts: [], weekStart: 1 }
const today = '2026-12-10'
let observers, visibility, root, host

class VisibilityObserver {
  constructor(callback, options) {
    this.callback = callback
    this.threshold = options.threshold
    this.disconnect = vi.fn()
    observers.push(this)
  }
  observe(target) { this.target = target }
  show(...ratios) {
    act(() => this.callback(ratios.map(intersectionRatio => ({
      target: this.target, intersectionRatio, isIntersecting: intersectionRatio > 0,
    }))))
  }
}

function render(props = {}) {
  act(() => root.render(<MemoryRouter><BuddyProgressReport S={profile} today={today} pt {...props} /></MemoryRouter>))
}

function foreground(next) {
  visibility.mockReturnValue(next)
  act(() => document.dispatchEvent(new Event('visibilitychange')))
}

function click(text) {
  const button = [...host.querySelectorAll('button')].find(node => node.textContent.trim() === text)
  act(() => button.click())
}

function wait(ms = 750) {
  act(() => vi.advanceTimersByTime(ms))
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ now: new Date(2026, 11, 10, 12) })
  visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  observers = []
  vi.stubGlobal('IntersectionObserver', VisibilityObserver)
  recordBuddySummaryActivity.mockReset().mockResolvedValue(true)
  useStore.setState({
    ready: true, user: { id: 'ana' }, sync: { held: false }, tourSandbox: false, pullState: vi.fn(),
    config: { buddySummaryActivity: true }, storedAppAccess: null,
  }, true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('requires a sustained view of the totals themselves and sends only the event and expected account', () => {
  render()
  expect(observers).toHaveLength(1)
  const [observer] = observers
  expect(observer.target).toBe(host.querySelector('.buddy-progress-totals'))
  expect(observer.threshold).toBe(0.5)
  wait()
  observer.show(0.49)
  wait()
  observer.show(0.8)
  wait(749)
  observer.show(0.2, 0.8)
  wait(749)
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
  wait(1)
  expect(recordBuddySummaryActivity).toHaveBeenCalledExactlyOnceWith('weekly-report', 'ana')
  expect(observer.disconnect).toHaveBeenCalledOnce()
  observer.show(1)
  wait()
  expect(recordBuddySummaryActivity).toHaveBeenCalledTimes(1)
})

it('starts a new observation on return to the foreground and discards old callbacks', () => {
  foreground('hidden')
  render()
  expect(observers).toHaveLength(0)
  foreground('visible')
  const [first] = observers
  first.show(1)
  wait(400)
  foreground('hidden')
  wait()
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
  foreground('visible')
  expect(observers).toHaveLength(2)
  expect(first.disconnect).toHaveBeenCalledOnce()
  first.show(1)
  wait()
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
  observers[1].show(1)
  wait()
  expect(recordBuddySummaryActivity).toHaveBeenCalledExactlyOnceWith('weekly-report', 'ana')
})

it('tracks different weekly and monthly reports once when each set of totals becomes visible', () => {
  render()
  observers.at(-1).show(1)
  wait()
  click('Anterior')
  observers.at(-1).show(1)
  wait()
  click('Atual')
  expect(observers).toHaveLength(2)
  click('Mês')
  observers.at(-1).show(1)
  wait()
  click('Anterior')
  observers.at(-1).show(1)
  wait()
  click('Semana')
  expect(observers).toHaveLength(4)
  expect(recordBuddySummaryActivity.mock.calls).toEqual([
    ['weekly-report', 'ana'], ['weekly-report', 'ana'], ['monthly-report', 'ana'], ['monthly-report', 'ana'],
  ])
})

it('invalidates observations between account changes and has no observation when signed out', () => {
  useStore.setState({ user: null })
  render()
  expect(observers).toHaveLength(0)
  act(() => useStore.setState({ user: { id: 'ana' } }))
  const [first] = observers
  first.show(1)
  wait(700)
  act(() => useStore.setState({ user: { id: 'bia' } }))
  first.show(1)
  wait()
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
  observers.at(-1).show(1)
  wait()
  expect(recordBuddySummaryActivity).toHaveBeenCalledExactlyOnceWith('weekly-report', 'bia')
})

it.each([
  ['readiness is pending', { ready: false }],
  ['profile sync is held', { sync: { held: true } }],
  ['session needs authentication', { sync: { auth: true } }],
  ['tour sandbox is active', { tourSandbox: true }],
  ['server does not advertise the activity', { config: {} }],
])('does not observe the totals when %s', (_reason, state) => {
  useStore.setState(state)
  render()
  wait()
  expect(observers).toHaveLength(0)
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
})

it('does not observe a notice period entirely outside the account history window', () => {
  useStore.setState({ config: { buddySummaryActivity: true, appAccess: { userId: 'ana', tier: 'free', historyDays: 30 } } })
  render({ noticePeriod: 'week', noticeStart: '2026-10-05' })
  expect(host.querySelector('.buddy-progress-totals dd').textContent).toBe('–')
  expect(observers).toHaveLength(0)
  click('Atual')
  observers.at(-1).show(1)
  wait()
  expect(recordBuddySummaryActivity).toHaveBeenCalledExactlyOnceWith('weekly-report', 'ana')
})

it('does not infer exposure in browsers without IntersectionObserver', () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  render()
  wait()
  expect(recordBuddySummaryActivity).not.toHaveBeenCalled()
})

it('does not retry from passive rerenders after a quiet failure', () => {
  recordBuddySummaryActivity.mockResolvedValue(false)
  render()
  observers[0].show(1)
  wait()
  render({ S: { ...profile } })
  foreground('hidden')
  foreground('visible')
  wait()
  expect(observers).toHaveLength(1)
  expect(recordBuddySummaryActivity).toHaveBeenCalledExactlyOnceWith('weekly-report', 'ana')
})
