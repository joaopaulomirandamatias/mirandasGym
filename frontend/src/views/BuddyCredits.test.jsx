// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddyCredits from './BuddyCredits.jsx'
import { api } from '../lib/api.js'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))

const packs = [{ id: 'trial', label: 'Recarga de teste', credits: 10, amountCents: 500 }]
const group = { source: 'group', targetKey: 'opaque-group', packs: [{ id: 'group-pack', label: 'Recarga de amigos', credits: 20, amountCents: 1000 }] }
const trainer = { source: 'trainer', targetKey: 'opaque-trainer', packs: [{ id: 'trainer-pack', label: 'Recarga do Personal', credits: 30, amountCents: 1500 }] }
const individual = { source: 'individual', packs }
const sandbox = overrides => ({ mode: 'sandbox', packs, canStartCheckout: true, checkout: null, ...overrides })
const sandboxUrl = 'https://sandbox.asaas.com/checkoutSession/show?id=test'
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

const DestinationOnReturn = () => <p>Saldo selecionado {useLocation().state?.fundingSource}</p>
const render = (entry = '/buddy/credits') => act(async () => root.render(<MemoryRouter initialEntries={[entry]}>
  <Routes><Route path="/buddy/credits" element={<BuddyCredits />} /><Route path="/buddy" element={<DestinationOnReturn />} /></Routes>
</MemoryRouter>))
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent === text)
const checkout = () => [...host.querySelectorAll('a')].find(node => node.textContent === 'Abrir checkout no Asaas Sandbox')
const click = text => act(async () => button(text).click())
async function select(source) {
  await act(async () => {
    const input = host.querySelector('select')
    input.value = source
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('uses the Sandbox catalog and waits for confirmation after opening a test checkout', async () => {
  api.mockResolvedValueOnce(sandbox())
    .mockResolvedValueOnce(sandbox({ canStartCheckout: false, checkout: { packId: 'trial', status: 'ready', url: sandboxUrl } }))
    .mockResolvedValueOnce(sandbox({ checkout: { packId: 'trial', status: 'paid' } }))
  await render()
  expect(host.textContent).toContain('10 créditos')
  await act(async () => button('Criar checkout de teste').click())
  expect(api.mock.calls[1][0]).toBe('/api/billing/buddy/topups')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ packId: 'trial' })
  expect(checkout().href).toBe(sandboxUrl)
  expect(host.querySelector('[role=status]').textContent).not.toContain('confirmado')
  await act(async () => button('Atualizar situação').click())
  expect(host.querySelector('[role=status]').textContent).toContain('Pagamento de teste confirmado')
  expect(checkout()).toBeUndefined()
})

it('hides an untrusted checkout destination and explains access restrictions', async () => {
  api.mockResolvedValueOnce(sandbox({
    canStartCheckout: false,
    checkout: { status: 'ready', url: 'https://sandbox.asaas.com.evil.test/check' },
  })).mockRejectedValueOnce({ status: 404, data: { code: 'billing-unavailable' } })
  await render()
  expect(checkout()).toBeUndefined()
  await act(async () => button('Atualizar situação').click())
  expect(host.querySelector('[role=alert]').textContent).toContain('Esta conta não tem acesso')
})

it('keeps the original checkout status visible when new payments are paused', async () => {
  api.mockResolvedValueOnce(sandbox({ packs: [], canStartCheckout: false,
    checkout: { source: 'group', packId: 'group-pack', packLabel: 'Recarga de amigos', status: 'ready' } }))
    .mockResolvedValueOnce(sandbox({ packs: [], canStartCheckout: false,
      checkout: { source: 'group', packId: 'group-pack', status: 'refunded' } }))
  await render()
  expect(host.textContent).toContain('Checkout anterior em andamento.')
  expect(host.textContent).toContain('Destino da recarga Grupo de amigos')
  expect(host.textContent).toContain('Pacote Recarga de amigos')
  expect(button('Criar checkout de teste')).toBeUndefined()
  expect(checkout()).toBeUndefined()
  await click('Atualizar situação')
  expect(host.textContent).toContain('Recarga estornada.')
})

it('keeps a registered checkout and destination reviews visible while the provider is unavailable', async () => {
  const ordered = { source: 'group', packId: 'group-pack', packLabel: 'Recarga de amigos', status: 'ready', url: sandboxUrl }
  const targetReview = { total: 1, group: 0, trainer: 1 }
  api.mockResolvedValueOnce(sandbox({ providerAvailable: false, packs: [], checkout: ordered, targetReview,
    destinations: [group] }))
    .mockResolvedValueOnce(sandbox({ providerAvailable: true, canStartCheckout: false, checkout: ordered,
      destinations: [group], targetReview }))
  await render('/buddy/credits?saldo=group')
  expect(host.textContent).toContain('Novas compras estão temporariamente indisponíveis.')
  expect(host.textContent).toContain('Destino da recarga Grupo de amigos')
  expect(host.textContent).toContain('Pacote Recarga de amigos')
  expect(host.textContent).toContain('Checkout anterior em andamento.')
  expect(host.textContent).toContain('Plano Personal · 1')
  expect(host.textContent).toContain('A conferência do destino original está pendente.')
  expect(host.querySelector('select')).toBeNull()
  expect(button('Criar checkout de teste')).toBeUndefined()
  expect(checkout()).toBeUndefined()

  await click('Atualizar situação')
  expect(host.textContent).not.toContain('Novas compras estão temporariamente indisponíveis.')
  expect(checkout().href).toBe(sandboxUrl)
  expect(api.mock.calls.every(([, request]) => !request.method)).toBe(true)
})

it.each([group, trainer])('uses the authorized catalog and only submits the opaque key for $source', async destination => {
  const destinations = [individual, group, trainer]
  const [pack] = destination.packs
  api.mockResolvedValueOnce(sandbox({ destinations })).mockResolvedValueOnce(sandbox({ destinations, canStartCheckout: false,
    checkout: { source: destination.source, packId: pack.id, status: 'ready', url: sandboxUrl } }))
  await render(`/buddy/credits?saldo=${destination.source}`)
  expect(host.querySelector('select').value).toBe(destination.source)
  expect(host.textContent).toContain(pack.label)
  expect(host.textContent).not.toContain(packs[0].label)
  expect(host.innerHTML).not.toContain(destination.targetKey)
  await click('Criar checkout de teste')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ packId: pack.id, source: destination.source, targetKey: destination.targetKey })
  expect(host.textContent).toContain(`Pacote ${pack.label}`)
  expect(checkout().href).toBe(sandboxUrl)
  expect(host.innerHTML).not.toContain(destination.targetKey)
})

it('restores the source and package from the checkout after a redirect with no URL intent', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [individual, group], checkout: { source: 'group', packId: 'group-pack', status: 'paid' } }))
  await render()
  expect(api.mock.calls[0][1]).toEqual(expect.objectContaining({ cache: 'no-store' }))
  expect(host.textContent).toContain('Destino da recarga Grupo de amigos')
  expect(host.textContent).toContain('Pacote Recarga de amigos')
  expect(host.textContent).toContain('novo ciclo elegível')
  expect(button('Criar checkout de teste')).toBeUndefined()
  await act(async () => host.querySelector('[aria-label="Voltar ao Buddy"]').click())
  expect(host.textContent).toBe('Saldo selecionado group')
})

it('requires an explicit new destination if the requested shared source is unavailable', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [individual] }))
  await render('/buddy/credits?saldo=group')
  expect(host.textContent).toContain('O saldo escolhido está indisponível')
  expect(host.querySelector('select').value).toBe('')
  expect(button('Criar checkout de teste')).toBeUndefined()
  expect(api).toHaveBeenCalledTimes(1)
  await select('individual')
  expect(button('Criar checkout de teste')).toBeTruthy()
  expect(api).toHaveBeenCalledTimes(1)
})

it('does not open an existing checkout for another source until the person chooses it', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [individual, group], canStartCheckout: false,
    checkout: { packId: 'trial', status: 'ready', url: sandboxUrl } }))
  await render('/buddy/credits?saldo=group')
  expect(host.textContent).toContain('Já há um checkout para outro saldo.')
  expect(checkout()).toBeUndefined()
  await click('Ver checkout de Conta individual')
  expect(checkout().href).toBe(sandboxUrl)
  expect(api).toHaveBeenCalledTimes(1)
})

it('hides the previous group checkout if authorization is revoked while refreshing', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [group], canStartCheckout: false,
    checkout: { source: 'group', packId: 'group-pack', status: 'ready', url: sandboxUrl } }))
    .mockRejectedValueOnce({ status: 403 })
  await render()
  expect(checkout()).toBeTruthy()
  await click('Atualizar situação')
  expect(checkout()).toBeUndefined()
  expect(host.textContent).not.toContain('Grupo de amigos')
  expect(host.textContent).not.toContain('Recarga de amigos')
})

it('keeps an order in review tied to its original source without linking to payment', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [individual], canStartCheckout: false,
    checkout: { source: 'trainer', packId: 'trainer-pack', status: 'review', url: sandboxUrl } }))
  await render()
  expect(host.textContent).toContain('Destino da recarga Plano Personal')
  expect(host.textContent).toContain('O Asaas ainda precisa confirmar o estado da cobrança.')
  expect(checkout()).toBeUndefined()
})

it('shows confirmed payments in BudBoost review separately from another checkout until they are resolved', async () => {
  const targetReview = { total: 2, group: 1, trainer: 1 }
  const ready = sandbox({ canStartCheckout: false, checkout: { packId: 'trial', status: 'ready', url: sandboxUrl } })
  api.mockResolvedValueOnce(sandbox({ targetReview }))
    .mockResolvedValueOnce({ ...ready, targetReview })
    .mockResolvedValueOnce(ready)
  await render()
  const review = () => host.querySelector('[aria-labelledby="buddy-topup-review"]')
  expect(review().textContent).toContain('2 pagamentos de teste confirmados pelo Asaas.')
  expect(review().textContent).toContain('O BudBoost está conferindo o destino original. Os créditos ainda não foram liberados.')
  expect(review().textContent).toContain('Grupo de amigos · 1')
  expect(review().textContent).toContain('Plano Personal · 1')
  expect(review().querySelector('a')).toBeNull()
  expect(checkout()).toBeUndefined()

  await click('Criar checkout de teste')
  expect(review().textContent).toContain('2 pagamentos de teste confirmados pelo Asaas.')
  expect(checkout().href).toBe(sandboxUrl)
  await click('Atualizar situação')
  expect(review()).toBeNull()
  expect(checkout().href).toBe(sandboxUrl)
})

it('blocks a response linked to the wrong source before the checkout URL can be opened', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [group] })).mockResolvedValueOnce(sandbox({ canStartCheckout: false,
    checkout: { packId: 'group-pack', status: 'ready', url: sandboxUrl } }))
  await render('/buddy/credits?saldo=group')
  await click('Criar checkout de teste')
  expect(host.querySelector('[role=alert]').textContent).toContain('vinculado a outro saldo')
  expect(checkout()).toBeUndefined()
})

it('clears an outdated target after a checkout rejection and preserves the explicit intent on refresh', async () => {
  api.mockResolvedValueOnce(sandbox({ destinations: [individual, group] }))
    .mockRejectedValueOnce({ status: 409, data: { code: 'billing-target-changed' } })
    .mockResolvedValueOnce(sandbox())
  await render('/buddy/credits?saldo=group')
  await click('Criar checkout de teste')
  expect(host.querySelector('[role=alert]').textContent).toContain('O destino da recarga mudou')
  expect(host.querySelector('select')).toBeNull()
  await click('Atualizar situação')
  expect(host.querySelector('select').value).toBe('')
  expect(button('Criar checkout de teste')).toBeUndefined()
  expect(api.mock.calls.filter(([, request]) => request.method === 'POST')).toHaveLength(1)
})
