// @vitest-environment node
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'

const js = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')
const scope = 'https://gym.example.com/myGym/'
const challengeId = 'grupo_1'

function worker(tabs) {
  const handlers = {}
  const clients = { matchAll: async () => tabs, openWindow: vi.fn() }
  const registration = { scope, getNotifications: async () => [], showNotification: vi.fn() }
  const self = { registration, clients, addEventListener(type, cb) { handlers[type] = cb } }
  new Function('self', 'location', js)(self, new URL('sw.js', scope))
  async function emit(type, payload) {
    let pending
    handlers[type]({ ...payload, waitUntil: value => { pending = value } })
    await pending
  }
  return { emit, clients, registration }
}

it('opens a verified challenge deep link inside the worker scope', async () => {
  const destination = scope + '#/desafios?id=grupo_1&aba=avisos'
  const unrelated = { url: 'https://gym.example.com/other/', focus: vi.fn() }
  const updated = { focus: vi.fn() }
  const tab = { url: scope, focus: vi.fn(), navigate: vi.fn(async () => updated) }
  const { emit, registration, clients } = worker([unrelated, tab])
  await emit('push', { data: { json: () => ({ title: 'BudBoost', challengeId, tag: 'budboost-challenge-' + challengeId }) } })
  const show = registration.showNotification.mock.calls[0][1]
  expect(show.data).toEqual({ challengeId })
  await emit('notificationclick', { notification: { ...show, close: vi.fn() } })
  expect(tab.navigate).toHaveBeenCalledWith(destination)
  expect(updated.focus).toHaveBeenCalledOnce()
  expect(unrelated.focus).not.toHaveBeenCalled()
  expect(clients.openWindow).not.toHaveBeenCalled()
})

it('ignores an external URL or unsafe ID and keeps existing push clicks unchanged', async () => {
  const { emit, registration, clients } = worker([])
  await emit('push', { data: { json: () => ({ tag: 'day-reminder', challengeId: '../../outside', url: 'https://other.example/' }) } })
  const show = registration.showNotification.mock.calls[0][1]
  expect(show.data).toBeUndefined()
  await emit('notificationclick', { notification: { ...show, close: vi.fn() } })
  expect(clients.openWindow).toHaveBeenCalledWith('./')
})

it('opens the week from a weekly push on the scoped Activity tab', async () => {
  const week = '2026-11-30'
  const { emit, registration, clients } = worker([])
  await emit('push', { data: { json: () => ({ title: 'BudBoost', challengeId, challengeWeekStart: week,
    tag: `budboost-challenge-${challengeId}-week-${week}`, url: 'https://other.example/' }) } })
  const show = registration.showNotification.mock.calls[0][1]
  expect(show.data).toEqual({ challengeId, challengeWeekStart: week })
  await emit('notificationclick', { notification: { ...show, close: vi.fn() } })
  expect(clients.openWindow).toHaveBeenCalledWith(scope + '#/desafios?id=grupo_1&aba=atividade&semana=2026-11-30')
})

it.each(['2026-12-01', '2026-02-30', '2026-13-01', '../outside', '2026-11-30&aba=detalhes'])('keeps an invalid week out of a normal challenge link (%s)', async week => {
  const { emit, registration, clients } = worker([])
  await emit('push', { data: { json: () => ({ challengeId, challengeWeekStart: week, tag: 'budboost-challenge-' + challengeId }) } })
  const show = registration.showNotification.mock.calls[0][1]
  expect(show.data).toEqual({ challengeId })
  await emit('notificationclick', { notification: { ...show, close: vi.fn() } })
  expect(clients.openWindow).toHaveBeenCalledWith(scope + '#/desafios?id=grupo_1&aba=avisos')
})

it('does not use the weekly destination when the notification tag carries a different week', async () => {
  const { emit, registration } = worker([])
  await emit('push', { data: { json: () => ({ challengeId, challengeWeekStart: '2026-11-30',
    tag: `budboost-challenge-${challengeId}-week-2026-12-07` }) } })
  expect(registration.showNotification.mock.calls[0][1].data).toBeUndefined()
})

it('keeps the regular notification in Avisos even when it carries a valid stray week', async () => {
  const { emit, registration, clients } = worker([])
  await emit('push', { data: { json: () => ({ challengeId, challengeWeekStart: '2026-11-30', tag: 'budboost-challenge-' + challengeId }) } })
  const show = registration.showNotification.mock.calls[0][1]
  expect(show.data).toEqual({ challengeId })
  await emit('notificationclick', { notification: { ...show, close: vi.fn(), data: { challengeId, challengeWeekStart: '2026-11-30' } } })
  expect(clients.openWindow).toHaveBeenCalledWith(scope + '#/desafios?id=grupo_1&aba=avisos')
})
