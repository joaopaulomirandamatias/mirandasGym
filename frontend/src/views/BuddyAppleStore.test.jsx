// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppleStoreAvailable } from '../lib/apple-store.js'
import BuddyAppleStore from './BuddyAppleStore.jsx'

const h = vi.hoisted(() => ({ state: {}, plugin: {}, api: vi.fn(), nav: vi.fn(), auth: null }))
vi.mock('../store/useStore.js', () => ({ useStore: Object.assign(selector => selector(h.state), { getState: () => h.state }) }))
vi.mock('../lib/api.js', () => ({ api: h.api, remoteAuth: () => h.auth }))
vi.mock('../lib/budboost.js', () => ({ BUDBOOST_SERVER: 'https://budboost.com.br' }))
vi.mock('../lib/mobile.js', () => ({ MOBILE: true }))
vi.mock('react-router-dom', () => ({ useNavigate: () => h.nav }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', isPluginAvailable: () => true },
  registerPlugin: () => h.plugin,
}))

const appAccountToken = 'a1f52e20-f94e-4f3b-ace5-ca67b9fc09d1'
const productId = 'credits.sandbox'
const signedTransactionInfo = 'header.payload.signature'
const proof = { appAccountToken, productId, transactionId: '12345', signedTransactionInfo }
const pilot = { billing: { appleStorePilot: true } }
const endpoint = '/api/billing/store/apple'
const offer = { productId, title: 'Recarga de teste', displayPrice: 'R$ 5,90' }
let host, root, event, purchases, balance, serverAccount

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  event = null
  purchases = []
  balance = 0
  serverAccount = 'ana'
  h.nav.mockClear()
  h.state = { user: { id: 'ana' }, config: pilot }
  h.auth = { base: 'https://budboost.com.br', headers: { Authorization: 'Bearer test-ana' } }
  h.plugin = {
    availability: vi.fn().mockResolvedValue({ available: true }),
    queryProducts: vi.fn().mockResolvedValue({ products: [offer] }),
    queryUnfinished: vi.fn(async () => ({ purchases })),
    launchPurchase: vi.fn().mockResolvedValue({ status: 'pending' }),
    finishTransaction: vi.fn(async () => { purchases = [] }),
    closeScope: vi.fn().mockResolvedValue(undefined),
    addListener: vi.fn(async (name, listener) => {
      expect(name).toBe('transactionsChanged')
      event = listener
      return { remove: async () => { event = null } }
    }),
  }
  h.api.mockReset().mockImplementation(async path => {
    if (path === '/api/me') return { user: { id: serverAccount } }
    if (path === '/api/buddy') return { fundingOptions: [{ source: 'individual', credits: balance }] }
    if (path === `${endpoint}/products`) return { mode: 'sandbox', appAccountToken, products: [{ productId, credits: 10 }] }
    if (path === `${endpoint}/purchase`) { balance = 10; return { status: 'granted' } }
    throw new Error('Unexpected API path')
  })
})

afterEach(() => { act(() => root.unmount()); host.remove() })

const mount = (view = <BuddyAppleStore userId="ana" />) => act(async () => { root.render(view) })
const button = name => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === name)
const click = name => act(async () => { button(name).click() })
const submissions = () => h.api.mock.calls.filter(([path]) => path === `${endpoint}/purchase`)

it('shows the native quote, holds a pending transaction, then refreshes the wallet after verified delivery', async () => {
  await mount()
  expect(host.textContent).toContain(offer.displayPrice)
  expect(button('Comprar').disabled).toBe(false)
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledWith({ productId, displayPrice: offer.displayPrice, appAccountToken, sessionId: expect.any(String) })
  expect(host.textContent).toContain('ainda está confirmando o pagamento')
  expect(button('Comprar').disabled).toBe(true)
  expect(submissions()).toHaveLength(0)
  purchases = [proof]
  await act(async () => { event() })
  expect(host.textContent).toContain('Recarga confirmada pelo BudBoost')
  expect(host.textContent).toContain('10 créditos na sua conta individual')
  expect(submissions().map(([, opts]) => JSON.parse(opts.body))).toEqual([{ signedTransactionInfo }])
  expect(h.plugin.finishTransaction).toHaveBeenCalledOnce()
  expect(button('Comprar').disabled).toBe(false)
})

it('lets the customer leave a pending approval and recovers a later approval on return', async () => {
  await mount()
  await click('Comprar')
  const { sessionId } = h.plugin.launchPurchase.mock.calls[0][0]
  await click('Verificar compras')
  expect(button('Comprar').disabled).toBe(true)
  expect(submissions()).toHaveLength(0)
  expect(h.plugin.finishTransaction).not.toHaveBeenCalled()
  expect(host.textContent).toContain('o pedido ainda pode ser aprovado')

  await click('Voltar ao Buddy')
  expect(h.nav).toHaveBeenCalledExactlyOnceWith('/buddy')
  await mount(null)
  expect(h.plugin.closeScope).toHaveBeenCalledExactlyOnceWith({ appAccountToken, sessionId })

  purchases = [proof]
  await mount()
  expect(h.plugin.queryUnfinished.mock.lastCall[0].sessionId).not.toBe(sessionId)
  expect(h.plugin.launchPurchase).toHaveBeenCalledOnce()
  expect(submissions().map(([, opts]) => JSON.parse(opts.body))).toEqual([{ signedTransactionInfo }])
  expect(h.plugin.finishTransaction).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('10 créditos na sua conta individual')
  expect(button('Comprar').disabled).toBe(false)
})

it('recovers an earlier transaction after reconnecting without launching a new purchase', async () => {
  purchases = [proof]
  const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  try {
    await mount()
    expect(host.textContent).toContain('Sem conexão')
    expect(submissions()).toHaveLength(0)
    onLine.mockReturnValue(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(submissions()).toHaveLength(1)
    expect(h.plugin.finishTransaction).toHaveBeenCalledOnce()
    expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  } finally {
    onLine.mockRestore()
  }
})

it('recovers a purchase despite a failed offer lookup and restores the offers on reconnection', async () => {
  purchases = [proof]
  h.plugin.queryProducts.mockRejectedValueOnce(new Error('StoreKit catalog temporarily unavailable'))
  await mount()
  expect(host.textContent).toContain('Algumas ofertas estão indisponíveis')
  expect(button('Comprar')).toBeUndefined()
  expect(submissions()).toHaveLength(1)
  expect(h.plugin.finishTransaction).toHaveBeenCalledOnce()

  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(h.plugin.queryProducts).toHaveBeenCalledTimes(2)
  expect(button('Comprar').disabled).toBe(false)
  expect(host.textContent).not.toContain('Algumas ofertas estão indisponíveis')
  await click('Verificar compras')
  expect(h.plugin.queryProducts).toHaveBeenCalledTimes(2)
  expect(submissions()).toHaveLength(1)
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
})

it('coalesces catalog recovery events during an unfinished purchase check', async () => {
  h.plugin.queryProducts.mockResolvedValueOnce({ products: [] })
  let finishCheck
  h.plugin.queryUnfinished.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve }))
  await mount()
  expect(host.textContent).toContain('Verificando compras…')
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(h.plugin.queryProducts).toHaveBeenCalledOnce()
  await act(async () => finishCheck({ purchases: [] }))
  expect(h.plugin.queryProducts).toHaveBeenCalledTimes(2)
  expect(button('Comprar').disabled).toBe(false)
  expect(h.plugin.queryUnfinished).toHaveBeenCalledTimes(2)
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
})

it('discards recovering offers if the paired bearer changes during the retry', async () => {
  h.plugin.queryProducts.mockResolvedValueOnce({ products: [] })
  let finishCatalog
  h.plugin.queryProducts.mockImplementationOnce(() => new Promise(resolve => { finishCatalog = resolve }))
  await mount()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(h.plugin.queryProducts).toHaveBeenCalledTimes(2)
  h.auth = { ...h.auth, headers: { Authorization: 'Bearer new-account' } }
  await act(async () => finishCatalog({ products: [offer] }))
  expect(button('Comprar')).toBeUndefined()
  expect(h.plugin.queryUnfinished).toHaveBeenCalledOnce()
  expect(submissions()).toHaveLength(0)
})

it('finishes an earlier grant after its offer leaves the catalog and only sells the current product', async () => {
  const currentProduct = 'credits.sandbox.replacement'
  const replacement = { productId: currentProduct, title: 'Recarga atual', displayPrice: 'R$ 9,00' }
  purchases = [proof]
  h.plugin.finishTransaction.mockRejectedValueOnce(new Error('StoreKit was interrupted'))
  await mount()
  expect(host.textContent).toContain('Ainda estamos concluindo a entrega')
  const firstScope = h.plugin.queryUnfinished.mock.calls[0][0]
  expect(firstScope).toMatchObject({ productIds: [productId], recoveryProductIds: [] })
  const initialApi = h.api.getMockImplementation()
  h.api.mockImplementation(async path => path === `${endpoint}/products` ? {
    mode: 'sandbox', appAccountToken, products: [{ productId: currentProduct, credits: 10 }], recoveryProductIds: [productId],
  } : initialApi(path))
  h.plugin.queryProducts.mockResolvedValueOnce({ products: [offer, replacement] })
  await click('Atualizar recargas')

  expect(h.plugin.queryProducts).toHaveBeenLastCalledWith({ productIds: [currentProduct] })
  expect(h.plugin.queryUnfinished).toHaveBeenLastCalledWith({ ...firstScope, productIds: [currentProduct], recoveryProductIds: [productId] })
  expect(h.plugin.finishTransaction).toHaveBeenCalledTimes(2)
  expect(h.plugin.finishTransaction).toHaveBeenLastCalledWith({
    sessionId: firstScope.sessionId, appAccountToken, transactionId: proof.transactionId, signedTransactionInfo, status: 'granted',
  })
  expect(host.textContent).toContain(replacement.title)
  expect(host.textContent).not.toContain(offer.title)
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledExactlyOnceWith({
    productId: currentProduct, displayPrice: replacement.displayPrice, sessionId: firstScope.sessionId, appAccountToken,
  })
})

it('rechecks an offer at checkout and keeps earlier receipts recoverable when sales pause', async () => {
  await mount()
  expect(button('Comprar').disabled).toBe(false)
  const initialApi = h.api.getMockImplementation()
  const paused = { mode: 'sandbox', appAccountToken, products: [], recoveryProductIds: [productId] }
  const preflight = Promise.withResolvers()
  let checks = 0
  h.api.mockImplementation(async (path, options) => {
    if (path !== `${endpoint}/products`) return initialApi(path, options)
    expect(options).toEqual({ cache: 'no-store' })
    return ++checks === 1 ? preflight.promise : paused
  })
  // The account remains eligible to recover its original grant while the visible quote ages.
  purchases = [proof]
  await act(async () => {
    const buy = button('Comprar')
    buy.click()
    buy.click()
  })
  expect(checks).toBe(1)
  expect(button('Comprar').disabled).toBe(true)
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  await act(async () => preflight.resolve(paused))
  expect(button('Comprar')).toBeUndefined()
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  expect(h.plugin.queryUnfinished.mock.lastCall[0]).toMatchObject({ productIds: [], recoveryProductIds: [productId] })
  expect(submissions().map(([, opts]) => JSON.parse(opts.body))).toEqual([{ signedTransactionInfo }])
  expect(h.plugin.finishTransaction).toHaveBeenCalledOnce()
})

it('requires a fresh tap on a changed credit amount and passes through the updated StoreKit price', async () => {
  await mount()
  const initialApi = h.api.getMockImplementation()
  h.api.mockImplementation(async (path, options) => path === `${endpoint}/products`
    ? { mode: 'sandbox', appAccountToken, products: [{ productId, credits: 25 }] }
    : initialApi(path, options))
  const displayPrice = 'R$ 8,90'
  h.plugin.queryProducts.mockResolvedValueOnce({ products: [{ ...offer, displayPrice }] })
  await click('Comprar')
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  expect(host.textContent).toContain('A oferta mudou')
  expect(host.textContent).toContain(`25 créditos · ${displayPrice}`)
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledExactlyOnceWith({ productId, displayPrice, appAccountToken, sessionId: expect.any(String) })
})

it('leaves StoreKit unopened if the offer check fails and allows a fresh retry', async () => {
  await mount()
  const initialApi = h.api.getMockImplementation()
  h.api.mockImplementationOnce(async (path, options) => {
    if (path === `${endpoint}/products`) throw new Error('Temporary network failure')
    return initialApi(path, options)
  })
  await click('Comprar')
  expect(host.textContent).toContain('Não foi possível confirmar a oferta no BudBoost')
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  await click('Comprar')
  expect(h.plugin.launchPurchase).toHaveBeenCalledOnce()
})

it('ignores a checkout offer returned after the paired bearer changes', async () => {
  await mount()
  const initialApi = h.api.getMockImplementation()
  const response = Promise.withResolvers()
  h.api.mockImplementation(async (path, options) => path === `${endpoint}/products` ? response.promise : initialApi(path, options))
  await click('Comprar')
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  h.auth = { ...h.auth, headers: { Authorization: 'Bearer test-other-account' } }
  await act(async () => response.resolve({ mode: 'sandbox', appAccountToken, products: [{ productId, credits: 10 }] }))
  expect(h.plugin.launchPurchase).not.toHaveBeenCalled()
  expect(submissions()).toHaveLength(0)
})

it('prevents direct access when the authenticated user differs or the server is not BudBoost', async () => {
  serverAccount = 'outra'
  await mount()
  expect(host.textContent).toContain('A sessão de compra mudou')
  expect(h.plugin.queryProducts).not.toHaveBeenCalled()
  expect(h.api).toHaveBeenCalledExactlyOnceWith('/api/me', { cache: 'no-store' })
  expect(button('Comprar')).toBeUndefined()
  h.auth.base = 'https://untrusted.example'
  h.state.user = { id: 'ana' }
  h.api.mockClear()
  await mount()
  expect(host.textContent).toContain('ambiente Sandbox')
  expect(h.api).not.toHaveBeenCalled()
})

it('drops a proof returned after the bearer changes while verifying unfinished purchases', async () => {
  purchases = [proof]
  h.plugin.queryUnfinished.mockImplementationOnce(async () => {
    h.auth = { ...h.auth, headers: { Authorization: 'Bearer test-other-account' } }
    return { purchases }
  })
  await mount()
  expect(submissions()).toHaveLength(0)
  expect(h.plugin.finishTransaction).not.toHaveBeenCalled()
})

it('drops an in-flight approval after sign-out and clears the native scope on unmount', async () => {
  purchases = [proof]
  const regular = h.api.getMockImplementation()
  h.api.mockImplementation(async path => {
    if (path !== `${endpoint}/purchase`) return regular(path)
    h.state.user = null
    return { status: 'granted' }
  })
  await mount()
  expect(submissions()).toHaveLength(1)
  expect(h.plugin.finishTransaction).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('Recarga confirmada')
  await mount(null)
  expect(h.plugin.closeScope).toHaveBeenCalledWith({ sessionId: expect.any(String), appAccountToken })
})

it('suppresses the CTA until the pilot and native Sandbox are both available', async () => {
  function Gate({ config }) { return <span>{useAppleStoreAvailable(config) ? 'Mostrar' : 'Ocultar'}</span> }
  await mount(<Gate config={{}} />)
  expect(host.textContent).toBe('Ocultar')
  expect(h.plugin.availability).not.toHaveBeenCalled()
  await mount(<Gate config={pilot} />)
  expect(host.textContent).toBe('Mostrar')
  await mount(<Gate config={{}} />)
  expect(host.textContent).toBe('Ocultar')
  expect(h.api).not.toHaveBeenCalled()
})
