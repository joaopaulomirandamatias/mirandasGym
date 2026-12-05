// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChallengeAlerts from './ChallengeAlerts.jsx'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api }))

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const item = { id: 'alert-a', kind: 'comment', checkinId: 'photo-a', actor: 'Ana', text: 'Comentou no seu check-in.', read: false, createdAt: 1796467200000 }
const initial = { delivery: 'off', browserReady: true, unreadCount: 1, nextOffset: null,
  items: [item], achievements: [{ key: 'days7', label: '7 dias de treino', shared: false }] }
let container, root

beforeEach(() => {
  api.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

async function render(openActivity = vi.fn()) {
  await act(async () => root.render(<ChallengeAlerts challengeId="group-a" openActivity={openActivity} />))
}

it('marks the visible alert read before opening a check-in', async () => {
  api.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ok: true })
  const open = vi.fn()
  await render(open)
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/read', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', alertId: 'alert-a' })
  })
  expect(open).toHaveBeenCalledWith({ checkinId: 'photo-a' })
})

it('keeps the user in the inbox if an alert is no longer visible', async () => {
  api.mockResolvedValueOnce(initial).mockRejectedValueOnce({ status: 404, message: 'Desafio ou aviso indisponível.' })
  const open = vi.fn()
  await render(open)
  await act(async () => container.querySelector('.challenge-alert').click())
  expect(open).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]').textContent).toMatch(/indisponível/)
})

it('makes sharing explicit and disables external delivery choices without a browser', async () => {
  api.mockResolvedValueOnce({ ...initial, browserReady: false }).mockResolvedValueOnce({
    ...initial, browserReady: false, achievements: [{ ...initial.achievements[0], shared: true }]
  })
  await render()
  expect(container.querySelector('option[value="daily"]').disabled).toBe(true)
  expect(api).toHaveBeenCalledTimes(1)
  await act(async () => container.querySelector('[aria-label="Compartilhar 7 dias de treino"]').click())
  expect(api).toHaveBeenNthCalledWith(2, '/api/challenges/alerts/share', {
    method: 'POST', body: JSON.stringify({ id: 'group-a', achievement: 'days7' })
  })
  expect(container.textContent).toContain('Compartilhada')
})
