// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddySubscriptions from './BuddySubscriptions.jsx'
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))

const plans = [
  { id: 'individual-test', kind: 'individual', label: 'Buddy Individual', credits: 50, amountCents: 1500 },
  { id: 'group-test', kind: 'group', label: 'Buddy Amigos', credits: 100, amountCents: 2600 },
]
const none = { status: 'none', canStartCheckout: true, canCancel: false }
const payload = (subscriptions = { individual: none, group: none }, offers = plans) => ({ mode: 'sandbox', plans: offers, subscriptions })
const active = { status: 'active', planId: 'group-test', canStartCheckout: false, canCancel: true, expiresAt: 1800000000000, revision: 'current-cycle' }
const endpoint = '/api/billing/buddy/subscriptions'
let host, root

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  api.mockReset()
  confirmSheet.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = () => act(async () => root.render(<MemoryRouter initialEntries={['/buddy/subscriptions?success=true']}>
  <BuddySubscriptions />
</MemoryRouter>))
const card = kind => [...host.querySelectorAll('section')].find(section => section.querySelector('h2')?.textContent === kind)
const checkout = () => [...host.querySelectorAll('a')].find(link => link.textContent === 'Abrir checkout no Asaas Sandbox')

it('starts checkout for the selected group plan and uses the server status after return', async () => {
  const url = 'https://sandbox.asaas.com/checkoutSession/show?id=test'
  api.mockResolvedValueOnce(payload())
    .mockResolvedValueOnce(payload({ individual: none, group: { status: 'ready', checkoutUrl: url } }))
    .mockResolvedValueOnce(payload({ individual: none, group: active }))
  await render()
  expect(host.textContent).not.toContain('Assinatura ativa')
  await act(async () => card('Grupo de amigos').querySelector('button').click())
  expect(api.mock.calls[1][0]).toBe(endpoint)
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ planId: 'group-test' })
  expect(checkout()?.href).toBe(url)
  expect(card('Grupo de amigos').textContent).toContain('Aguardando pagamento')
  await act(async () => host.querySelector('section button').click())
  expect(api.mock.calls[2][1].method).toBeUndefined()
  expect(card('Grupo de amigos').textContent).toContain('Assinatura ativa')
  expect(checkout()).toBeUndefined()
})

it('requires cancellation confirmation and sends the current revision', async () => {
  api.mockResolvedValueOnce(payload({ individual: none, group: active }))
    .mockResolvedValueOnce(payload({ individual: none, group: { ...active, status: 'cancelled', canCancel: false } }))
  await render()
  await act(async () => card('Grupo de amigos').querySelector('button').click())
  expect(api).toHaveBeenCalledTimes(1)
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(api.mock.calls[1][0]).toBe(endpoint + '/cancel')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ kind: 'group', revision: 'current-cycle' })
  expect(card('Grupo de amigos').textContent).toContain('Renovação cancelada')
  expect(card('Grupo de amigos').querySelector('time')?.dateTime).toBe(new Date(active.expiresAt).toISOString())
})

it('omits ineligible group offers and rejects any checkout link outside the Sandbox', async () => {
  api.mockResolvedValueOnce(payload({
    individual: { status: 'ready', checkoutUrl: 'https://sandbox.asaas.com.example.org/pay' },
    group: { ...none, canStartCheckout: false },
  }, [plans[0]]))
  await render()
  expect(card('Grupo de amigos')).toBeUndefined()
  expect(checkout()).toBeUndefined()
})
