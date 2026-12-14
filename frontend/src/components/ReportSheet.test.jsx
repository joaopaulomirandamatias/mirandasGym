// @vitest-environment happy-dom
// "Performance report (PDF)": the range picker says what it will cover and hands that range to
// the printout, the four-week default included.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ S: null, config: null, printReport: vi.fn() }))
vi.mock('../store/useStore.js', () => {
  const snap = () => ({ S: mocks.S, user: { id: 'ana', name: 'Ana' }, config: mocks.config })
  const useStore = selector => (selector ? selector(snap()) : snap())
  useStore.getState = snap
  return { useStore }
})
vi.mock('../lib/report-print.js', () => ({ printReport: (...a) => mocks.printReport(...a) }))

const { ReportSheet } = await import('./ReportSheet.jsx')
const { todayISO } = await import('../lib/format.js')
const { reportRange } = await import('../lib/report.js')

let root, host, close
const iso = n => { const d = new Date(); d.setHours(12); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }

beforeEach(() => {
  mocks.printReport.mockReset()
  mocks.config = null
  mocks.S = { unit: 'kg', workouts: [{ id: 'a', d: iso(2), entries: [] }, { id: 'b', d: iso(20), entries: [] }, { id: 'c', d: iso(60), entries: [] }], bodyweight: [] }
  close = vi.fn()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(<ReportSheet close={close} />))
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const button = text => [...host.querySelectorAll('button')].find(b => b.textContent.trim() === text)
const summary = () => host.querySelector('[data-report-summary]').textContent

describe('ReportSheet', () => {
  it('starts on four weeks and counts the workouts in it', () => {
    expect(button('4 weeks').getAttribute('aria-pressed')).toBe('true')
    expect(summary()).toContain('2 workouts')
  })

  it('switches range and prints exactly that range for the signed-in person', () => {
    act(() => button('7 days').click())
    expect(summary()).toContain('1 workout')
    act(() => button('Create PDF').click())
    expect(close).toHaveBeenCalled()
    const [S, opts] = mocks.printReport.mock.calls[0]
    expect(S).toBe(mocks.S)
    expect(opts).toMatchObject({ range: '7d', owner: 'Ana', from: reportRange('7d', { today: todayISO() }).from, to: todayISO() })
  })

  it('custom shows two dates', () => {
    act(() => button('Custom').click())
    expect(host.querySelectorAll('[data-datefield]')).toHaveLength(2)
    act(() => button('3 months').click())
    expect(summary()).toContain('3 workouts')
  })

  it('uses the plan’s date window for the History PDF and preserves the explicit export from Settings', () => {
    mocks.config = { appAccess: { userId: 'ana', tier: 'free', historyDays: 30 } }
    act(() => root.render(<ReportSheet key="history" close={close} fromHistory />))
    expect(button('3 months')).toBeUndefined()
    act(() => button('Create PDF').click())
    const [limited, range] = mocks.printReport.mock.calls[0]
    expect(limited.workouts.map(w => w.id)).toEqual(['a', 'b'])
    const { from, to } = reportRange('4w', { today: todayISO() })
    expect(range).toMatchObject({ range: 'custom', from, to, historyFrom: iso(29) })
    act(() => root.render(<ReportSheet key="settings" close={close} />))
    act(() => button('3 months').click())
    act(() => button('Create PDF').click())
    expect(mocks.printReport.mock.calls[1][0]).toBe(mocks.S)
    expect(mocks.S.workouts).toHaveLength(3)
  })

  it('restores an open History report’s original range after Essential is reactivated', () => {
    const essential = { userId: 'ana', tier: 'essential', historyDays: null, expiresAt: Date.now() + 60_000 }
    const renderHistory = () => act(() => root.render(<ReportSheet key="history" close={close} fromHistory />))
    mocks.config = { appAccess: essential }
    renderHistory()
    act(() => button('3 months').click())
    expect(summary()).toContain('3 workouts')

    mocks.config = { appAccess: { userId: 'ana', tier: 'free', historyDays: 30 } }
    renderHistory()
    expect(summary()).toContain('2 workouts')
    act(() => button('Create PDF').click())
    expect(mocks.printReport.mock.calls[0][1]).toMatchObject({ historyFrom: iso(29) })

    mocks.config = { appAccess: { ...essential, expiresAt: Date.now() + 120_000 } }
    renderHistory()
    expect(summary()).toContain('3 workouts')
    act(() => button('Create PDF').click())
    const [data, range] = mocks.printReport.mock.calls[1]
    expect(data).toBe(mocks.S)
    expect(range.range).toBe('3m')
    expect(range.historyFrom).toBeUndefined()
  })
})
