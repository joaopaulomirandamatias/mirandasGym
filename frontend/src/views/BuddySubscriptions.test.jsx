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

const render = (entry = '/buddy/subscriptions?success=true') => act(async () => root.render(<MemoryRouter initialEntries={[entry]}>
  <BuddySubscriptions />
</MemoryRouter>))
const card = kind => [...host.querySelectorAll('section')].find(section => section.querySelector('h2')?.textContent === kind)
const checkout = () => [...host.querySelectorAll('a')].find(link => link.textContent === 'Abrir checkout no Asaas Sandbox')

it.each([
  [{ fromAccount: true }, 'Voltar à conta', '/settings/account'],
  [null, 'Voltar ao Buddy', '/buddy'],
  [{ fromAccount: 'true', returnTo: '/admin' }, 'Voltar ao Buddy', '/buddy'],
])('keeps the back link scoped to its expected origin (%j)', async (state, label, path) => {
  api.mockResolvedValue(payload())
  await render({ pathname: '/buddy/subscriptions', state })
  const back = host.querySelector('header a')
  expect(back.getAttribute('aria-label')).toBe(label)
  expect(back.getAttribute('href')).toBe(path)
  expect(back.dataset.back).toBe(path)
})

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

it('preserves cancellation of an open checkout whose link is no longer offered', async () => {
  api.mockResolvedValue(payload({ individual: {
    status: 'ready', planId: 'individual-test', canStartCheckout: false, canCancelCheckout: true, revision: 'old-checkout',
  }, group: none }))
  await render()
  const pending = card('Individual')
  expect(pending.querySelector('[role="status"]').textContent).toBe('Checkout em andamento.')
  expect(pending.querySelector('button').textContent).toBe('Cancelar checkout')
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

it.each([{}, { providerAvailable: true }])('keeps subscription cancellation when new offers are paused (%j)', async provider => {
  api.mockResolvedValueOnce({
    ...payload({ individual: { ...none, canStartCheckout: false }, group: active }, []), ...provider,
  })
    .mockResolvedValueOnce(payload({ group: { ...active, status: 'cancelled', canCancel: false } }, []))
  await render()
  expect(host.textContent).toContain('Novas assinaturas estão indisponíveis para esta conta')
  expect(host.textContent).not.toContain('Criar checkout de teste')
  expect(card('Individual')).toBeUndefined()
  expect(card('Grupo de amigos').querySelector('time')?.dateTime).toBe(new Date(active.expiresAt).toISOString())
  await act(async () => card('Grupo de amigos').querySelector('button').click())
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ kind: 'group', revision: 'current-cycle' })
  expect(card('Grupo de amigos').textContent).toContain('Renovação cancelada')
})

it('keeps the paid cycle and its expiry visible when the provider is unavailable', async () => {
  const ready = { status: 'ready', canStartCheckout: true, canCancelCheckout: true, revision: 'checkout-version',
    checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=test' }
  api.mockResolvedValue({ ...payload({ individual: ready, group: active }), providerAvailable: false })
  await render()

  expect(host.textContent).toContain('Os benefícios dos ciclos pagos confirmados continuam disponíveis até o vencimento.')
  expect(host.textContent).toContain('Compras e cancelamentos estão temporariamente indisponíveis.')
  expect(card('Grupo de amigos').textContent).toContain('Assinatura ativa.')
  expect(card('Grupo de amigos').querySelector('time')?.dateTime).toBe(new Date(active.expiresAt).toISOString())
  expect(card('Individual').textContent).toContain('Checkout em andamento.')
  expect(card('Individual').querySelector('button')).toBeNull()
  expect(card('Grupo de amigos').querySelector('button')).toBeNull()
  expect(checkout()).toBeUndefined()
  expect(api).toHaveBeenCalledOnce()
})

it('blocks a confirmation opened before a fresh read-only snapshot', async () => {
  api.mockResolvedValueOnce(payload({ group: active }))
    .mockResolvedValueOnce({ ...payload({ group: active }, []), providerAvailable: false })
  await render()
  await act(async () => card('Grupo de amigos').querySelector('button').click())
  const confirm = confirmSheet.mock.calls[0][0].onConfirm
  await act(async () => host.querySelector('section button').click())
  await act(async () => confirm())

  expect(api.mock.calls.map(([, options]) => options.method)).toEqual([undefined, undefined])
  expect(card('Grupo de amigos').textContent).toContain('Assinatura ativa.')
})

it('hides stale provider actions after a 503 and restores controls only after a successful consultation', async () => {
  const ready = { status: 'ready', canCancelCheckout: true, revision: 'checkout-version',
    checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=test' }
  const snapshot = payload({ individual: ready, group: active })
  api.mockResolvedValueOnce(snapshot)
    .mockRejectedValueOnce({ status: 503, data: { code: 'billing-provider-unavailable' } })
    .mockResolvedValueOnce({ ...snapshot, providerAvailable: true })
  await render()
  expect(checkout()).toBeDefined()
  await act(async () => card('Grupo de amigos').querySelector('button').click())
  const confirm = confirmSheet.mock.calls[0][0].onConfirm
  await act(async () => confirm())
  expect(card('Grupo de amigos').textContent).toContain('Assinatura ativa.')
  expect(card('Grupo de amigos').querySelector('button')).toBeNull()
  expect(checkout()).toBeUndefined()
  expect(host.querySelector('[role=alert]').textContent).toContain('Atualize a situação')
  await act(async () => confirm())
  expect(api).toHaveBeenCalledTimes(2)

  await act(async () => host.querySelector('section button').click())
  expect(api.mock.calls[2][1].method).toBeUndefined()
  expect(card('Grupo de amigos').querySelector('button').textContent).toContain('Cancelar renovação')
  expect(checkout()).toBeDefined()
})

it('cancels the checkout without asking to cancel a renewal', async () => {
  api.mockResolvedValueOnce(payload({ individual: {
    status: 'ready', canCancelCheckout: true, revision: 'checkout-version',
    checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=test',
  }, group: none })).mockResolvedValueOnce(payload({ individual: {
    status: 'checkout-cancelled', canStartCheckout: true,
  }, group: none }))
  await render()
  const individual = card('Individual')
  expect(individual.textContent).not.toContain('Cancelar renovação')
  await act(async () => individual.querySelector('button').click())
  expect(confirmSheet.mock.calls[0][0].confirmText).toBe('Cancelar checkout')
  await act(async () => confirmSheet.mock.calls[0][0].onConfirm())
  expect(api.mock.calls[1][0]).toBe(endpoint + '/cancel')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ kind: 'individual', revision: 'checkout-version', action: 'checkout' })
  expect(individual.textContent).toContain('Checkout cancelado')
  expect(checkout()).toBeUndefined()
})

it('keeps the old payment link hidden while checkout cancellation is unconfirmed', async () => {
  const response = Promise.withResolvers()
  const ready = { status: 'ready', canCancelCheckout: true, revision: 'checkout-version',
    checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=test' }
  api.mockResolvedValueOnce(payload({ individual: ready, group: none })).mockReturnValueOnce(response.promise)
  await render()
  expect(checkout()).toBeDefined()
  await act(async () => card('Individual').querySelector('button').click())
  await act(async () => { void confirmSheet.mock.calls[0][0].onConfirm() })
  expect(checkout()).toBeUndefined()
  await act(async () => response.reject({ status: 503, data: { code: 'billing-provider-unavailable' } }))
  expect(checkout()).toBeUndefined()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Atualize a situação')
  api.mockResolvedValueOnce(payload({ individual: ready, group: none }))
  await act(async () => host.querySelector('section button').click())
  expect(checkout()).toBeDefined()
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
