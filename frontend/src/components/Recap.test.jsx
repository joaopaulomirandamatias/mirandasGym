// @vitest-environment happy-dom
// Your week / Your month: the Home card on the first day of a week, its sheet, and the ×.
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { DEF, useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { RecapHomeCard } from './Recap.jsx'

vi.mock('../lib/report-print.js', () => ({ printReport: vi.fn() }))
const { printReport } = await import('../lib/report-print.js')
const BENCH = '0025'
const mounted = []
const render = el => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => root.render(el))
  return host
}
const wk = d => ({ id: 'w' + d, d, start: new Date(d + 'T10:00:00').getTime(), end: new Date(d + 'T11:00:00').getTime(), prs: [BENCH], entries: [{ id: BENCH, target: { mode: 'reps' }, sets: [{ w: 100, r: 5, done: true }] }] })
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-26T09:00:00'))   // a Monday
  printReport.mockClear()
  useUI.setState({ sheets: [] })
  useStore.setState({ S: { ...structuredClone(DEF), weekStart: 1, workouts: [wk('2026-10-20'), wk('2026-10-22')] }, user: null, config: null })
})
afterEach(() => { act(() => { mounted.splice(0).forEach(r => r.unmount()) }); vi.useRealTimers() })

describe('Your week on Home', () => {
  it('shows last week on a Monday, opens the sheet with Share and PDF, and the × puts it away', () => {
    const host = render(<RecapHomeCard S={useStore.getState().S} />)
    expect(host.querySelector('.card-head-title').textContent).toBe('Your week')
    expect(host.querySelector('.card-head-sub').textContent).toBe('2 workouts · 1,000 kg · 2 new bests')
    act(() => host.querySelector('.recap-card .tap-main').click())
    const sheet = useUI.getState().sheets.at(-1)
    const sh = render(sheet.render(() => {}))
    expect([...sh.querySelectorAll('.recap-v')].map(e => e.textContent)).toEqual(['2', '1,000 kg', '2', '1'])
    act(() => [...sh.querySelectorAll('button')].find(b => b.textContent.includes('Save as PDF')).click())
    expect(printReport).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ range: 'custom', from: '2026-10-19', to: '2026-10-25' }))
    act(() => host.querySelector('[aria-label="Put it away"]').click())
    expect(useStore.getState().S.recapSeen).toBe('w:2026-10-19')
  })
  it('switched off, no card', () => {
    useStore.setState(s => ({ S: { ...s.S, recap: false } }))
    expect(render(<RecapHomeCard S={useStore.getState().S} />).textContent).toBe('')
  })
})

it('passes the history boundary to the monthly recap PDF that is visible on Free', () => {
  vi.setSystemTime(new Date('2027-03-01T09:00:00'))
  useStore.setState({ user: { id: 'ana', name: 'Ana' }, config: { appAccess: { userId: 'ana', tier: 'free', historyDays: 30 } },
    S: { ...structuredClone(DEF), workouts: [wk('2027-01-27'), wk('2027-01-31'), wk('2027-02-14')] } })
  const S = useStore.getState().S
  const host = render(<RecapHomeCard S={S} />)
  act(() => host.querySelector('.recap-card .tap-main').click())
  const sheet = useUI.getState().sheets.at(-1)
  const sh = render(sheet.render(() => {}))
  act(() => [...sh.querySelectorAll('button')].find(b => b.textContent.includes('Save as PDF')).click())
  const [profile, opts] = printReport.mock.calls[0]
  expect(opts).toMatchObject({ range: 'custom', from: '2027-02-01', to: '2027-02-28', historyFrom: '2027-01-31' })
  expect(profile.workouts.map(w => w.d)).toEqual(['2027-01-31', '2027-02-14'])
  expect(S.workouts).toHaveLength(3)
})
