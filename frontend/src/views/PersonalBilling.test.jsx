// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PersonalBilling from './PersonalBilling.jsx'
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))
vi.mock('../sheets.jsx', () => ({ confirmSheet: vi.fn() }))
vi.mock('../components/BuddyPersonalAllocations.jsx', () => ({ default: () => null }))

const endpoint = '/api/billing/personal'
const balanceEndpoint = '/api/buddy/personal-credits'
const orderId = '74170a66-c675-4836-bb3c-f2ddb83f54e4'
const cycle = { limit: 3, startsAt: 1796461200000, expiresAt: 1799139600000, buddyCredits: 24 }
const balance = { credits: { available: 18, limit: 24 } }
const renewal = (status = 'active') => ({ orderId, status, canCancel: status !== 'cancelled' })
const checkoutPath = endpoint + '/checkout/cancel'
const offer = { id: 'sandbox', label: 'Pacote de teste', seats: 3, amountCents: 2500 }
const hosted = 'https://sandbox.asaas.com/checkoutSession/show?id=fixture'
const checkoutSnapshot = (status = 'ready', extra = {}) => snapshot('active', {
  checkout: { status, orderId, canCancel: ['ready', 'cancelling'].includes(status), ...(status === 'ready' ? { url: hosted } : {}) },
  plan: { limit: 0 }, renewal: null, plans: [offer], canStartCheckout: status === 'cancelled', ...extra,
})
const snapshot = (status, extra = {}) => ({
  mode: 'sandbox', plans: [], canStartCheckout: false, checkout: { status: 'paid' }, plan: cycle,
  renewal: renewal(status), ...extra,
})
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

const render = (account = 'first') => act(async () => root.render(<MemoryRouter initialEntries={[
  { pathname: '/trainer/billing', state: { fromAccount: true } },
]}><PersonalBilling key={account} /></MemoryRouter>))
const button = name => [...host.querySelectorAll('button')].find(el => el.textContent.trim() === name)
const click = name => act(async () => button(name).click())
const confirm = () => act(async () => confirmSheet.mock.calls.at(-1)[0].onConfirm())
const checkoutLink = () => host.querySelector(`a[href="${hosted}"]`)

it('confirms the specific order and keeps the balance of an already paid cycle', async () => {
  api.mockResolvedValueOnce(snapshot('active')).mockResolvedValueOnce(balance)
    .mockResolvedValueOnce(snapshot('cancelled')).mockResolvedValueOnce(balance)
  await render()
  await click('Cancelar renovação')
  expect(api.mock.calls.map(([path]) => path)).toEqual([endpoint, balanceEndpoint])
  expect(confirmSheet.mock.calls[0][0].message).toContain('ciclo já pago')
  await confirm()
  expect(api.mock.calls[2]).toEqual([endpoint + '/cancel', {
    method: 'POST', body: JSON.stringify({ orderId }), signal: expect.any(AbortSignal),
  }])
  expect(host.textContent).toContain('Renovação cancelada.')
  expect(host.textContent).toContain('3 vagas válidas até')
  expect(host.textContent).toContain('18 de 24 créditos')
  expect(button('Cancelar renovação')).toBeUndefined()
})

it('reads a pending cancellation on refresh and retries the same order without another checkout', async () => {
  const managed = { checkout: null, plan: { limit: 0, startsAt: 0, expiresAt: 0 } }
  api.mockResolvedValueOnce(snapshot('active', managed))
    .mockRejectedValueOnce({ status: 503, data: { code: 'billing-provider-unavailable' } })
    .mockResolvedValueOnce(snapshot('cancelling', managed)).mockResolvedValueOnce(snapshot('cancelled', managed))
  await render()
  expect(host.querySelector('[data-back]').getAttribute('data-back')).toBe('/settings/account')
  await click('Cancelar renovação')
  await confirm()
  expect(host.querySelector('[role="alert"]').textContent).toContain('O Asaas ainda não confirmou o cancelamento')
  expect(button('Cancelar renovação')).toBeUndefined()
  await confirm()
  expect(api.mock.calls.map(([path]) => path)).toEqual([endpoint, endpoint + '/cancel'])
  await click('Atualizar situação')
  expect(host.textContent).toContain('Cancelamento aguardando a confirmação')
  await confirm()
  expect(api.mock.calls.map(([path]) => path)).toEqual([endpoint, endpoint + '/cancel', endpoint])
  await click('Tentar cancelar novamente')
  await confirm()
  expect(api.mock.calls.filter(([path]) => path === endpoint + '/cancel').map(([, options]) => JSON.parse(options.body)))
    .toEqual([{ orderId }, { orderId }])
  expect(host.textContent).toContain('Renovação cancelada.')
  expect(button('Criar checkout de teste')).toBeUndefined()
})

it('keeps the paid seats and available Buddy balance visible in read-only mode', async () => {
  api.mockResolvedValueOnce(snapshot('active', { providerAvailable: false })).mockResolvedValueOnce(balance)
  await render()
  expect(host.textContent).toContain('3 vagas válidas até')
  expect(host.textContent).toContain('18 de 24 créditos')
  expect(host.textContent).toContain('Compras e cancelamentos estão temporariamente indisponíveis.')
  expect(button('Atualizar situação')).toBeDefined()
  expect(button('Cancelar renovação')).toBeUndefined()
  expect(button('Criar checkout de teste')).toBeUndefined()
})

it('blocks an old checkout link and already-open confirmation when a refresh moves to read-only mode', async () => {
  api.mockResolvedValueOnce(checkoutSnapshot('ready', { providerAvailable: true }))
    .mockResolvedValueOnce(checkoutSnapshot('ready', { providerAvailable: false }))
  await render()
  expect(checkoutLink()).not.toBeNull()
  await click('Cancelar checkout')
  await click('Atualizar situação')
  expect(checkoutLink()).toBeNull()
  expect(button('Cancelar checkout')).toBeUndefined()
  await confirm()
  expect(api.mock.calls.map(([path, options]) => [path, options.method])).toEqual([[endpoint, undefined], [endpoint, undefined]])
})

it('does not use a stale snapshot after a 503 on refresh or a later malformed consultation', async () => {
  api.mockResolvedValueOnce(checkoutSnapshot())
    .mockRejectedValueOnce({ status: 503, data: { code: 'billing-provider-unavailable' } })
    .mockResolvedValueOnce({ providerAvailable: true })
    .mockResolvedValueOnce(checkoutSnapshot())
  await render()
  await click('Atualizar situação')
  expect(checkoutLink()).toBeNull()
  expect(button('Cancelar checkout')).toBeUndefined()
  await click('Atualizar situação')
  expect(checkoutLink()).toBeNull()
  expect(button('Cancelar checkout')).toBeUndefined()
  await click('Atualizar situação')
  expect(checkoutLink()).not.toBeNull()
  expect(button('Cancelar checkout')).toBeDefined()
})

it('ignores a stale confirmation after a different account opens the screen', async () => {
  api.mockResolvedValueOnce(snapshot('active')).mockResolvedValueOnce(balance)
    .mockResolvedValueOnce(snapshot('active', { renewal: null, checkout: null, plan: { limit: 0 } }))
  await render()
  await click('Cancelar renovação')
  await render('another-account')
  await confirm()
  expect(api.mock.calls.map(([path]) => path)).toEqual([endpoint, balanceEndpoint, endpoint])
  expect(button('Cancelar renovação')).toBeUndefined()
})

it('hides the hosted link during checkout cancellation and accepts the verified terminal status', async () => {
  const pending = Promise.withResolvers()
  api.mockResolvedValueOnce(checkoutSnapshot()).mockReturnValueOnce(pending.promise)
  await render()
  expect(checkoutLink()).not.toBeNull()
  expect(button('Cancelar renovação')).toBeUndefined()
  await click('Cancelar checkout')
  expect(api).toHaveBeenCalledTimes(1)
  await act(async () => { void confirmSheet.mock.calls[0][0].onConfirm() })
  expect(api.mock.calls[1]).toEqual([checkoutPath, { method: 'POST', body: JSON.stringify({ orderId }), signal: expect.any(AbortSignal) }])
  expect(checkoutLink()).toBeNull()
  expect(button('Criar checkout de teste')).toBeUndefined()
  await act(async () => pending.resolve(checkoutSnapshot('cancelled')))
  expect(host.textContent).toContain('Checkout cancelado.')
  expect(button('Cancelar checkout')).toBeUndefined()
  expect(button('Criar checkout de teste')).toBeDefined()
})

it('refreshes automatically if the checkout was paid before cancellation', async () => {
  api.mockResolvedValueOnce(checkoutSnapshot())
    .mockRejectedValueOnce({ status: 409, data: { code: 'billing-checkout-completed' } })
    .mockResolvedValueOnce(checkoutSnapshot('reconciling'))
  await render()
  await click('Cancelar checkout')
  await confirm()
  expect(api.mock.calls.map(([url]) => url)).toEqual([endpoint, checkoutPath, endpoint])
  expect(host.querySelector('[role="alert"]').textContent).toContain('este checkout foi pago')
  expect(host.textContent).not.toContain('Checkout cancelado.')
  expect(checkoutLink()).toBeNull()
  expect(button('Criar checkout de teste')).toBeUndefined()
})

it('keeps a stale checkout link hidden after a temporary failure and retries the same order', async () => {
  api.mockResolvedValueOnce(checkoutSnapshot())
    .mockRejectedValueOnce({ status: 503, data: { code: 'billing-provider-unavailable' } })
    .mockResolvedValueOnce(checkoutSnapshot())
    .mockResolvedValueOnce(checkoutSnapshot('cancelling'))
    .mockResolvedValueOnce(checkoutSnapshot('cancelled'))
  await render()
  await click('Cancelar checkout')
  await confirm()
  expect(checkoutLink()).toBeNull()
  expect(button('Cancelar checkout').disabled).toBe(true)
  await click('Atualizar situação')
  expect(checkoutLink()).toBeNull()
  expect(host.textContent).toContain('Cancelamento do checkout aguardando a confirmação')
  await click('Tentar cancelar checkout novamente')
  await confirm()
  expect(api.mock.calls.filter(([url]) => url === checkoutPath).map(([, options]) => JSON.parse(options.body)))
    .toEqual([{ orderId }, { orderId }])
  expect(host.textContent).toContain('Checkout cancelado.')
})
