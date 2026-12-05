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
