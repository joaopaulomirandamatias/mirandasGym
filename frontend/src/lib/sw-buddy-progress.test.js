// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')
const origin = 'https://gym.example.com'
const base = origin + '/myGym/'
const week = { kind: 'buddy-progress', period: 'week', start: '2026-12-06' }
const month = { kind: 'buddy-progress', period: 'month', start: '2026-12-01' }

function worker({ scope = base, tabs = [] } = {}) {
  const handlers = new Map()
  const clients = { matchAll: async () => tabs, openWindow: vi.fn() }
  const registration = { scope, getNotifications: async () => [], showNotification: vi.fn() }
  const location = new URL('sw.js', scope)
  const self = { registration, clients, addEventListener: (type, callback) => handlers.set(type, callback) }
  runInNewContext(source, { self, location, URL, URLSearchParams })

  function emit(type, event) {
    let pending
    handlers.get(type)({ ...event, waitUntil: promise => { pending = promise } })
    return pending
  }

  return {
    open: clients.openWindow,
    async push(payload) {
      await emit('push', { data: { json: () => payload } })
      return registration.showNotification.mock.lastCall[1]
    },
    async click(notification) {
      const close = vi.fn()
      await emit('notificationclick', { notification: { ...notification, close } })
      expect(close).toHaveBeenCalledOnce()
    },
  }
}

describe('personal Buddy summary notifications', () => {
  it.each([
    [base, week, base + '#/central?period=week&start=2026-12-06'],
    [origin + '/', month, origin + '/#/central?period=month&start=2026-12-01'],
  ])('opens the report at its registered app base %s', async (scope, payload, destination) => {
    const w = worker({ scope })
    const shown = await w.push({ ...payload, url: 'https://outside.example/', uid: 'other', account: 'other', ref: 'email',
      tag: 'budboost-challenge-123', challengeId: '123' })
    expect(shown.data).toEqual(payload)
    expect(shown.tag).toBe(`budboost-buddy-progress-${payload.period}-${payload.start}`)
    await w.click(shown)
    expect(w.open).toHaveBeenCalledWith(destination)
  })

  it('navigates and focuses the controlled app window', async () => {
    const sibling = { url: origin + '/another/', focus: vi.fn(), navigate: vi.fn() }
    const updated = { focus: vi.fn() }
    const tab = { url: base, focus: vi.fn(), navigate: vi.fn(async () => updated) }
    const w = worker({ tabs: [sibling, tab] })
    await w.click(await w.push(week))
    expect(tab.navigate).toHaveBeenCalledWith(base + '#/central?period=week&start=2026-12-06')
    expect(updated.focus).toHaveBeenCalledOnce()
    expect(sibling.focus).not.toHaveBeenCalled()
    expect(sibling.navigate).not.toHaveBeenCalled()
    expect(w.open).not.toHaveBeenCalled()
  })

  it('just focuses a window already at the requested report', async () => {
    const tab = { url: base + '#/central?period=month&start=2026-12-01', focus: vi.fn(), navigate: vi.fn() }
    const w = worker({ tabs: [tab] })
    await w.click(await w.push(month))
    expect(tab.focus).toHaveBeenCalledOnce()
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(w.open).not.toHaveBeenCalled()
  })

  it('opens the scoped report if the previous app window cannot navigate', async () => {
    const tab = { url: base, focus: vi.fn(), navigate: vi.fn(async () => { throw new Error('Closed') }) }
    const w = worker({ tabs: [tab] })
    await w.click(await w.push(month))
    expect(tab.focus).not.toHaveBeenCalled()
    expect(w.open).toHaveBeenCalledWith(base + '#/central?period=month&start=2026-12-01')
  })

  it.each([
    { period: 'year' }, { period: null }, { kind: 'weekly-recap' }, { kind: undefined },
    { start: '2026-2-1' }, { start: '2026-13-01' }, { start: '2026-02-29' },
    { start: '2026-04-31' }, { start: { date: '2026-12-01' } },
    { start: '2026-12-01&account=other' }, { start: '2026-12-01T00:00:00Z' },
  ])('rejects unexpected routing fields %j at receipt and click', async patch => {
    const w = worker()
    const payload = { ...month, ...patch, url: 'https://outside.example/' }
    const notification = await w.push(payload)
    expect(notification.data).toBeUndefined()
    await w.click({ ...notification, data: payload })
    expect(w.open).toHaveBeenCalledWith('./')
  })

  it('falls back to normal focus for malformed Buddy data with challenge fields', async () => {
    const tab = { url: base, focus: vi.fn(), navigate: vi.fn() }
    const w = worker({ tabs: [tab] })
    const payload = { ...month, period: '-', tag: 'budboost-challenge-grupo', challengeId: 'grupo' }
    const shown = await w.push(payload)
    expect(shown.data).toBeUndefined()
    await w.click({ ...shown, data: payload })
    expect(tab.focus).toHaveBeenCalledOnce()
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(w.open).not.toHaveBeenCalled()
  })

  it('treats a JSON null payload as a generic notification', async () => {
    const w = worker()
    await w.click(await w.push(null))
    expect(w.open).toHaveBeenCalledWith('./')
  })
})
