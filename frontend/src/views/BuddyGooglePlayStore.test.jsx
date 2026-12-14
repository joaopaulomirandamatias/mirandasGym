// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BuddyGooglePlayStore, { useGooglePlayStoreAvailable } from './BuddyGooglePlayStore.jsx'

const h = vi.hoisted(() => ({ state: {}, plugin: {}, api: vi.fn(), nav: vi.fn() }))
vi.mock('../store/useStore.js', () => ({ useStore: Object.assign(selector => selector(h.state), { getState: () => h.state }) }))
vi.mock('../lib/api.js', () => ({ api: h.api }))
vi.mock('../lib/mobile.js', () => ({ MOBILE: true }))
vi.mock('../lib/channel.js', () => ({ getChannel: async () => 'play' }))
vi.mock('react-router-dom', () => ({ useNavigate: () => h.nav }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true },
  registerPlugin: () => h.plugin }))

const accountId = 'k'.repeat(43)
const productId = 'credits.pilot'
const purchaseToken = 'literal-token-pilot'
const pilot = { billing: { googlePlayStorePilot: true } }
const endpoint = '/api/billing/store/google-play'
const offer = { productId, title: 'Recarga Beta', formattedPrice: 'GBP 3.59', currencyCode: 'GBP', priceMicros: '3590000' }
let host, root, callback, purchases, backendState, balance

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  callback = null
  purchases = []
  backendState = 'pending'
  balance = 0
  h.state = { user: { id: 'ana' }, config: pilot }
  h.plugin = {
    availability: vi.fn().mockResolvedValue({ available: true }),
    addListener: vi.fn(async (event, listener) => {
      expect(event).toBe('purchasesUpdated')
      callback = listener
      return { remove: vi.fn(async () => { callback = null }) }
    }),
    queryProducts: vi.fn(async () => ({ products: [offer] })),
    queryPurchases: vi.fn(async () => ({ purchases })),
    launchPurchase: vi.fn(async () => ({ status: 'launched' })),
  }
  h.api.mockReset().mockImplementation(async path => {
    if (path === '/api/buddy') return { fundingOptions: [{ source: 'individual', credits: balance }] }
    if (path === endpoint) return { obfuscatedAccountId: accountId, testOnly: true, products: [{ productId, credits: 7 }] }
    if (path === `${endpoint}/purchases`) {
      if (backendState === 'granted') { balance = 7; return { status: 'granted', credits: 7 } }
      return { status: backendState }
    }
    throw new Error('unexpected route')
  })
})

afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers() })

const mount = (view = <BuddyGooglePlayStore userId="ana" />) => act(async () => { root.render(view) })
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === label)
const click = label => act(async () => { button(label).click() })

it('passes the exact Play quote and server binding, and updates the wallet after verified delivery', async () => {
  await mount()
  expect(host.textContent).toContain(offer.formattedPrice)
  expect(button('Comprar').disabled).toBe(false)
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledWith({ productId, priceMicros: '3590000', currencyCode: 'GBP', obfuscatedAccountId: accountId })
  expect(host.textContent).toContain('Aguardando o retorno do Google Play')
  expect(host.textContent).not.toContain('Recarga confirmada')
  purchases = [{ productId, purchaseToken, state: 'pending' }]
  await act(async () => { callback({ status: 'changed' }) })
  expect(host.textContent).toContain('ainda está confirmando')
  expect(button('Comprar').disabled).toBe(true)
  purchases = [{ productId, purchaseToken, state: 'purchased' }]
  backendState = 'granted'
  await act(async () => { callback({ status: 'changed' }) })
  expect(host.textContent).toContain('Sua conta recebeu 7 créditos')
  expect(host.textContent).toContain('7 créditos na sua conta individual')
  expect(h.api.mock.calls.filter(([path]) => path.endsWith('/purchases')).map(([, opts]) => JSON.parse(opts.body)))
    .toEqual(Array(2).fill({ productId, purchaseToken }))
})

it('does not open Google Play for an offer withdrawn while the page is open', async () => {
  await mount()
  expect(button('Comprar').disabled).toBe(false)
  const fetch = h.api.getMockImplementation()
  h.api.mockImplementation((path, options) => path === endpoint
    ? Promise.reject(Object.assign(new Error('store-unavailable'), { status: 404 }))
    : fetch(path, options))

  await click('Comprar')

  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  expect(button('Comprar')).toBeUndefined()
  expect(host.querySelector('[role="alert"]').textContent).toContain('Não foi possível confirmar as recargas disponíveis')
  await click('Verificar compras')
  expect(h.plugin.queryPurchases).toHaveBeenCalledTimes(2)
})

it('asks for another confirmation if the server changes the credits on the same Play product', async () => {
  await mount()
  const fetch = h.api.getMockImplementation()
  h.api.mockImplementation((path, options) => path === endpoint
    ? Promise.resolve({ obfuscatedAccountId: accountId, testOnly: true, products: [{ productId, credits: 12 }] })
    : fetch(path, options))

  await click('Comprar')

  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  expect(host.textContent).toContain('12 créditos')
  expect(host.textContent).toContain('Confira a oferta atual')
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledTimes(1)
})

it('checks an offer once and ignores its result if the account changes during the check', async () => {
  await mount()
  let resolveCatalog
  const pendingCatalog = new Promise(resolve => { resolveCatalog = resolve })
  const fetch = h.api.getMockImplementation()
  h.api.mockImplementation((path, options) => path === endpoint ? pendingCatalog : fetch(path, options))
  await act(async () => {
    button('Comprar').click()
    button('Comprar').click()
  })
  expect(h.api.mock.calls.filter(([path]) => path === endpoint)).toHaveLength(2)
  expect(host.textContent).toContain('Conferindo a recarga')

  h.state = { ...h.state, user: { id: 'bia' } }
  await act(async () => { resolveCatalog({ obfuscatedAccountId: accountId, testOnly: true, products: [{ productId, credits: 7 }] }) })
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
})

it('refreshes the wallet when a pending purchase disappears between Play queries', async () => {
  vi.useFakeTimers()
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(25_000) })
  const requests = path => h.api.mock.calls.filter(([url]) => url === path).length
  const fetch = h.api.getMockImplementation()
  let resolveInitialBalance
  const initialBalance = new Promise(resolve => { resolveInitialBalance = resolve })
  h.api.mockImplementation((path, options) => path === '/api/buddy' && requests(path) === 1
    ? initialBalance : fetch(path, options))
  purchases = [{ productId, purchaseToken, state: 'pending' }]
  await mount()
  expect(host.textContent).toContain('ainda está confirmando')

  await tick()
  expect(h.plugin.queryPurchases).toHaveBeenCalledTimes(2)
  expect(requests('/api/buddy')).toBe(1)

  // The server received confirmation and consumed the purchase before this query.
  purchases = []
  balance = 7
  await tick()
  expect(host.textContent).not.toContain('ainda está confirmando')
  expect(host.textContent).not.toContain('Recarga confirmada')
  expect(host.textContent).toContain('7 créditos na sua conta individual')
  expect(requests(`${endpoint}/purchases`)).toBe(1)
  expect(requests('/api/buddy')).toBe(2)

  await act(async () => { resolveInitialBalance({ fundingOptions: [{ source: 'individual', credits: 0 }] }) })
  expect(host.textContent).toContain('7 créditos na sua conta individual')

  await click('Verificar compras')
  expect(h.plugin.queryPurchases).toHaveBeenCalledTimes(4)
  expect(requests('/api/buddy')).toBe(3)
})

it('ignores a pending-purchase balance response after the account changes', async () => {
  vi.useFakeTimers()
  purchases = [{ productId, purchaseToken, state: 'pending' }]
  await mount(<BuddyGooglePlayStore key="ana" userId="ana" />)

  const fetch = h.api.getMockImplementation()
  let resolveOldBalance
  const oldBalance = new Promise(resolve => { resolveOldBalance = resolve })
  h.api.mockImplementation(async (path, options) => path === '/api/buddy' && h.state.user.id === 'ana'
    ? oldBalance : fetch(path, options))
  purchases = []
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000) })
  expect(h.api.mock.calls.filter(([path]) => path === '/api/buddy')).toHaveLength(2)

  h.state = { ...h.state, user: { id: 'bia' } }
  balance = 3
  await mount(<BuddyGooglePlayStore key="bia" userId="bia" />)
  expect(host.textContent).toContain('3 créditos na sua conta individual')

  await act(async () => { resolveOldBalance({ fundingOptions: [{ source: 'individual', credits: 7 }] }) })
  expect(host.textContent).toContain('3 créditos na sua conta individual')
  expect(host.textContent).not.toContain('7 créditos na sua conta individual')
})

it('hides direct access when the backend pilot or Play install is unavailable', async () => {
  h.plugin.availability.mockResolvedValueOnce({ available: false })
  await mount()
  expect(host.textContent).toContain('Android instalado pelo Google Play')
  expect(h.api).not.toHaveBeenCalled()
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
})

it('exposes the settings gate only after validating native capabilities and ignores a disabled pilot', async () => {
  function Gate({ config }) { return useGooglePlayStoreAvailable(config) ? <span>Mostrar recargas</span> : <span>Ocultar recargas</span> }
  await mount(<Gate config={{}} />)
  expect(host.textContent).toBe('Ocultar recargas')
  expect(h.plugin.availability).not.toHaveBeenCalled()
  await mount(<Gate config={pilot} />)
  expect(host.textContent).toBe('Mostrar recargas')
  expect(h.api).not.toHaveBeenCalled()
})

it('keeps checkout closed when offline and loads Play offers again after reconnecting', async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'onLine')
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
  try {
    await mount()
    expect(host.textContent).toContain('Sem conexão')
    expect(h.api).not.toHaveBeenCalled()
    expect(button('Verificar compras').disabled).toBe(true)
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(host.textContent).toContain(offer.formattedPrice)
    expect(button('Comprar').disabled).toBe(false)
  } finally {
    if (original) Object.defineProperty(navigator, 'onLine', original)
    else delete navigator.onLine
  }
})
