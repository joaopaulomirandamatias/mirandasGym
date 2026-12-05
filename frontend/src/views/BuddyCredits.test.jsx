// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddyCredits from './BuddyCredits.jsx'
import { api } from '../lib/api.js'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))

const packs = [{ id: 'trial', label: 'Recarga de teste', credits: 10, amountCents: 500 }]
let host, root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  api.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = () => act(async () => root.render(<MemoryRouter><BuddyCredits /></MemoryRouter>))
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent === text)
const checkout = () => [...host.querySelectorAll('a')].find(node => node.textContent === 'Abrir checkout no Asaas Sandbox')

it('uses the Sandbox catalog and waits for confirmation after opening a test checkout', async () => {
  api.mockResolvedValueOnce({ packs, canStartCheckout: true, checkout: null })
    .mockResolvedValueOnce({
      packs, canStartCheckout: false,
      checkout: { packId: 'trial', status: 'ready', url: 'https://sandbox.asaas.com/checkoutSession/show?id=test' },
    })
    .mockResolvedValueOnce({ packs, canStartCheckout: true, checkout: { packId: 'trial', status: 'paid' } })
  await render()
  expect(host.textContent).toContain('10 créditos')
  await act(async () => button('Criar checkout de teste').click())
  expect(api.mock.calls[1][0]).toBe('/api/billing/buddy/topups')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ packId: 'trial' })
  expect(checkout().href).toBe('https://sandbox.asaas.com/checkoutSession/show?id=test')
  expect(host.querySelector('[role=status]').textContent).not.toContain('confirmado')
  await act(async () => button('Atualizar situação').click())
  expect(host.querySelector('[role=status]').textContent).toContain('Pagamento de teste confirmado')
  expect(checkout()).toBeUndefined()
})

it('hides an untrusted checkout destination and explains access restrictions', async () => {
  api.mockResolvedValueOnce({
    packs, canStartCheckout: false,
    checkout: { status: 'ready', url: 'https://sandbox.asaas.com.evil.test/check' },
  }).mockRejectedValueOnce({ data: { code: 'billing-unavailable' } })
  await render()
  expect(checkout()).toBeUndefined()
  await act(async () => button('Atualizar situação').click())
  expect(host.querySelector('[role=alert]').textContent).toContain('Esta conta não tem acesso')
})
