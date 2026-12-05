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
  await click('Atualizar situação')
  expect(host.textContent).toContain('Cancelamento aguardando a confirmação')
  await click('Tentar cancelar novamente')
  await confirm()
  expect(api.mock.calls.filter(([path]) => path === endpoint + '/cancel').map(([, options]) => JSON.parse(options.body)))
    .toEqual([{ orderId }, { orderId }])
  expect(host.textContent).toContain('Renovação cancelada.')
  expect(button('Criar checkout de teste')).toBeUndefined()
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
