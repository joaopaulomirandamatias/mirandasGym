// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applePurchaseRecovery, appleStoreBridge, loadAppleCatalog, newAppleStoreSession, useAppleStoreAvailable } from './apple-store.js'

const h = vi.hoisted(() => ({
  native: true, platform: 'ios', registered: true, mobile: true, builtInServer: 'https://budboost.com.br',
  bridge: { availability: vi.fn() }, register: vi.fn(),
}))
vi.mock('./mobile.js', () => ({ get MOBILE() { return h.mobile } }))
vi.mock('./budboost.js', () => ({ get BUDBOOST_SERVER() { return h.builtInServer } }))
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => h.native,
    getPlatform: () => h.platform,
    isPluginAvailable: name => h.registered && name === 'BuddyAppleStore',
  },
  registerPlugin: name => { h.register(name); return h.bridge },
}))

const endpoint = '/api/billing/store/apple'
const pilot = { billing: { appleStorePilot: true } }
const appAccountToken = 'a1f52e20-f94e-4f3b-ace5-ca67b9fc09d1'
const otherAccount = '7d15bf60-0aee-4eb2-913e-ab587ea4903f'
const productId = 'credits.sandbox'
const sessionId = '0935b7c6-ab82-4ed6-a7ff-c17d10ba8aff'
const transactionId = '18446744073709551615'
const signedTransactionInfo = 'header.payload.signature'
const proof = { appAccountToken: appAccountToken.toUpperCase(), productId, transactionId, signedTransactionInfo }
const catalog = { mode: 'sandbox', appAccountToken, products: [{ productId, credits: 25 }] }

const recovery = (overrides = {}) => {
  const bridge = {
    queryUnfinished: vi.fn().mockResolvedValue({ purchases: [proof] }),
    finishTransaction: vi.fn().mockResolvedValue(undefined),
  }
  const request = vi.fn().mockResolvedValue({ status: 'granted' })
  const active = vi.fn().mockReturnValue(true)
  return {
    bridge, request, active,
    store: applePurchaseRecovery({ bridge, request, active, sessionId, appAccountToken, productIds: [productId], ...overrides }),
  }
}

afterEach(() => {
  Object.assign(h, { native: true, platform: 'ios', registered: true, mobile: true, builtInServer: 'https://budboost.com.br' })
  vi.resetAllMocks()
})

it('gates the native bridge by mobile build, first-party server, pilot, platform and verified Sandbox', async () => {
  expect(await appleStoreBridge({ billing: { appleStorePilot: false } })).toBeNull()
  h.native = false
  expect(await appleStoreBridge(pilot)).toBeNull()
  h.native = true
  h.platform = 'android'
  expect(await appleStoreBridge(pilot)).toBeNull()
  h.platform = 'ios'
  h.registered = false
  expect(await appleStoreBridge(pilot)).toBeNull()
  h.registered = true
  h.builtInServer = null
  expect(await appleStoreBridge(pilot)).toBeNull()
  h.builtInServer = 'https://budboost.com.br'
  h.mobile = false
  expect(await appleStoreBridge(pilot)).toBeNull()
  expect(h.register).not.toHaveBeenCalled()
  h.mobile = true
  h.bridge.availability.mockResolvedValueOnce({ available: false }).mockResolvedValueOnce({ available: true })
  expect(await appleStoreBridge(pilot)).toBeNull()
  expect(await appleStoreBridge(pilot)).toBe(h.bridge)
  expect(h.register).toHaveBeenCalledWith('BuddyAppleStore')
})

describe('availability of the chat entry point', () => {
  let host, root, connection
  function Entry({ config }) {
    return useAppleStoreAvailable(config) ? 'App Store' : null
  }
  const show = (account, config = pilot) => act(async () => { root.render(createElement(Entry, { key: account, config })) })
  const online = () => window.dispatchEvent(new Event('online'))
  const visible = () => document.dispatchEvent(new Event('visibilitychange'))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    host = document.createElement('div')
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => { root.unmount() })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('makes the entry point available after the same screen reconnects', async () => {
    connection.mockReturnValue(false)
    h.bridge.availability.mockResolvedValue({ available: true })
    await show('one')
    expect(host.textContent).toBe('')
    expect(h.bridge.availability).not.toHaveBeenCalled()
    connection.mockReturnValue(true)
    await act(async () => { online(); visible() })
    expect(h.bridge.availability).toHaveBeenCalledTimes(1)
    expect(host.textContent).toBe('App Store')
  })

  it('queues one retry on return to the foreground when the first lookup is still pending', async () => {
    let failLookup
    h.bridge.availability.mockImplementationOnce(() => new Promise((_resolve, reject) => { failLookup = reject }))
      .mockResolvedValue({ available: true })
    await show('one')
    await act(async () => { visible(); visible(); online() })
    expect(h.bridge.availability).toHaveBeenCalledTimes(1)
    await act(async () => { failLookup(new Error('StoreKit temporarily unavailable')) })
    expect(h.bridge.availability).toHaveBeenCalledTimes(2)
    expect(host.textContent).toBe('App Store')
  })

  it('discards results after switching accounts and preserves the pilot gate', async () => {
    let acceptOldLookup
    h.bridge.availability.mockImplementationOnce(() => new Promise(resolve => { acceptOldLookup = resolve }))
      .mockResolvedValueOnce({ available: false })
    await show('one')
    await show('two')
    await act(async () => { acceptOldLookup({ available: true }) })
    expect(host.textContent).toBe('')
    expect(h.bridge.availability).toHaveBeenCalledTimes(2)
    await show('two', { billing: { appleStorePilot: false } })
    await act(async () => { online(); visible() })
    expect(h.bridge.availability).toHaveBeenCalledTimes(2)
    expect(host.textContent).toBe('')
  })
})

it('generates independent UUIDs for each app purchase scope', () => {
  const first = newAppleStoreSession()
  expect(first).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(newAppleStoreSession()).not.toBe(first)
})

it('joins configured credits with localized quotes from StoreKit', async () => {
  const request = vi.fn().mockResolvedValue({ ...catalog, appAccountToken: appAccountToken.toUpperCase() })
  const offer = { productId, title: 'Recarga teste', displayPrice: 'R$ 7,50' }
  const bridge = {
    queryProducts: vi.fn().mockResolvedValue({ products: [
      { ...offer, displayPrice: '' }, { ...offer, productId: 'unknown' }, offer, { ...offer, displayPrice: 'fake' },
    ] }),
  }
  expect(await loadAppleCatalog(bridge, request)).toEqual({
    appAccountToken, productIds: [productId], recoveryProductIds: [], offers: [{ ...offer, credits: 25 }], offersUnavailable: false,
  })
  expect(request).toHaveBeenCalledWith(`${endpoint}/products`, { cache: 'no-store' })
  expect(bridge.queryProducts).toHaveBeenCalledWith({ productIds: [productId] })
})

it('preserves recovery scope when StoreKit price is unavailable and rejects untrusted catalogs', async () => {
  const bridge = { queryProducts: vi.fn().mockRejectedValue(new Error('offline')) }
  expect(await loadAppleCatalog(bridge, async () => catalog)).toEqual({
    appAccountToken, productIds: [productId], recoveryProductIds: [], offers: [], offersUnavailable: true,
  })
  await expect(loadAppleCatalog(bridge, async () => ({ ...catalog, mode: 'production' }))).rejects.toThrow()
  await expect(loadAppleCatalog(bridge, async () => ({ ...catalog, appAccountToken: 'a' }))).rejects.toThrow()
  await expect(loadAppleCatalog(bridge, async () => ({ ...catalog, products: [...catalog.products, ...catalog.products] }))).rejects.toThrow()
})

it('validates optional historical products without asking StoreKit for old offers', async () => {
  const bridge = { queryProducts: vi.fn().mockResolvedValue({ products: [] }) }
  const history = Array.from({ length: 48 }, (_, i) => `credits.old.${i}`)
  expect((await loadAppleCatalog(bridge, async () => ({ ...catalog, recoveryProductIds: history }))).recoveryProductIds).toEqual(history)
  expect(bridge.queryProducts).toHaveBeenCalledExactlyOnceWith({ productIds: [productId] })
  for (const invalid of [null, 'credits.old', [...history, 'credits.extra'], ['../']]) {
    await expect(loadAppleCatalog(bridge, async () => ({ ...catalog, recoveryProductIds: invalid }))).rejects.toThrow()
  }
})

it('submits only the JWS for the current user and finishes only after receiving granted', async () => {
  const { bridge, request, store } = recovery()
  bridge.queryUnfinished.mockResolvedValue({ purchases: [
    { ...proof, appAccountToken: otherAccount }, { ...proof, productId: 'unlisted' },
    { ...proof, signedTransactionInfo: 'bad' }, { ...proof, transactionId: Number(transactionId) }, proof, proof,
  ] })
  expect(await store.refresh()).toEqual({ granted: 1, revoked: 0, retry: 0, rejected: 0 })
  expect(bridge.queryUnfinished).toHaveBeenCalledWith({ sessionId, appAccountToken, productIds: [productId], recoveryProductIds: [] })
  expect(request).toHaveBeenCalledExactlyOnceWith(`${endpoint}/purchase`, {
    method: 'POST', body: JSON.stringify({ signedTransactionInfo }),
  })
  expect(bridge.finishTransaction).toHaveBeenCalledExactlyOnceWith({
    transactionId, signedTransactionInfo, sessionId, appAccountToken, status: 'granted',
  })
  expect(request.mock.invocationCallOrder[0]).toBeLessThan(bridge.finishTransaction.mock.invocationCallOrder[0])
})

it('checks account and server approval when recovering a retired product without any sale offers', async () => {
  const { bridge, request, store } = recovery({ productIds: [], recoveryProductIds: [productId] })
  bridge.queryUnfinished.mockResolvedValue({ purchases: [
    { ...proof, appAccountToken: otherAccount }, { ...proof, productId: 'different.old.product' }, proof,
  ] })
  request.mockRejectedValueOnce(Object.assign(new Error('unknown product'), { status: 404 })).mockResolvedValueOnce({ status: 'revoked' })
  expect((await store.refresh()).retry).toBe(1)
  expect(bridge.finishTransaction).not.toHaveBeenCalled()
  expect((await store.refresh()).revoked).toBe(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith(`${endpoint}/purchase`, { method: 'POST', body: JSON.stringify({ signedTransactionInfo }) })
  expect(bridge.queryUnfinished).toHaveBeenLastCalledWith({ sessionId, appAccountToken, productIds: [], recoveryProductIds: [productId] })
  expect(bridge.finishTransaction).toHaveBeenCalledExactlyOnceWith({
    sessionId, appAccountToken, transactionId, signedTransactionInfo, status: 'revoked',
  })
})

it('deduplicates concurrent recovery and retries transport failures without finishing', async () => {
  const { bridge, request, store } = recovery()
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'revoked' })
  const first = store.refresh()
  expect(store.refresh()).toBe(first)
  expect((await first).retry).toBe(1)
  expect((await store.refresh()).retry).toBe(1)
  expect(bridge.finishTransaction).not.toHaveBeenCalled()
  expect((await store.refresh()).revoked).toBe(1)
  expect(bridge.finishTransaction).toHaveBeenCalledExactlyOnceWith({
    transactionId, signedTransactionInfo, sessionId, appAccountToken, status: 'revoked',
  })
})

it('keeps a refused JWS unfinished and reports that verification failed', async () => {
  const { bridge, request, store } = recovery()
  request.mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 400 }))
  expect((await store.refresh()).rejected).toBe(1)
  expect(bridge.finishTransaction).not.toHaveBeenCalled()
})

it('reuses verified delivery while retrying finish and resubmits when the same transaction has a changed signature', async () => {
  const { bridge, request, store } = recovery()
  bridge.finishTransaction.mockRejectedValueOnce(new Error('StoreKit error'))
  expect(await store.refresh()).toEqual({ granted: 1, revoked: 0, retry: 1, rejected: 0 })
  expect(await store.refresh()).toEqual({ granted: 0, revoked: 0, retry: 0, rejected: 0 })
  expect(request).toHaveBeenCalledTimes(1)
  expect(bridge.finishTransaction).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce({ status: 'revoked' })
  bridge.queryUnfinished.mockResolvedValue({ purchases: [{ ...proof, signedTransactionInfo: 'different.payload.signature' }] })
  expect((await store.refresh()).revoked).toBe(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(bridge.finishTransaction).toHaveBeenLastCalledWith({
    transactionId, signedTransactionInfo: 'different.payload.signature', sessionId, appAccountToken, status: 'revoked',
  })
})

it('rechecks a revoked receipt before retrying finish, even with the same signature', async () => {
  const { bridge, request, store } = recovery()
  request.mockResolvedValueOnce({ status: 'revoked' }).mockRejectedValueOnce(new Error('offline'))
  bridge.finishTransaction.mockRejectedValueOnce(new Error('StoreKit error'))
  expect(await store.refresh()).toEqual({ granted: 0, revoked: 1, retry: 1, rejected: 0 })
  expect(bridge.finishTransaction).toHaveBeenCalledExactlyOnceWith({
    transactionId, signedTransactionInfo, sessionId, appAccountToken, status: 'revoked',
  })

  // With no fresh decision, leave the unfinished transaction available for recovery.
  expect(await store.refresh()).toEqual({ granted: 0, revoked: 0, retry: 1, rejected: 0 })
  expect(bridge.finishTransaction).toHaveBeenCalledTimes(1)

  // The signed refund reversal now lets the server grant the original receipt.
  expect(await store.refresh()).toEqual({ granted: 1, revoked: 0, retry: 0, rejected: 0 })
  expect(request).toHaveBeenCalledTimes(3)
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe(`${endpoint}/purchase`)
    expect(JSON.parse(options.body)).toEqual({ signedTransactionInfo })
  }
  expect(bridge.finishTransaction).toHaveBeenCalledTimes(2)
  expect(bridge.finishTransaction).toHaveBeenLastCalledWith({
    transactionId, signedTransactionInfo, sessionId, appAccountToken, status: 'granted',
  })
})

it('discard late results from a different session before submitting a proof or finishing a transaction', async () => {
  const { bridge, request, store, active } = recovery()
  bridge.queryUnfinished.mockImplementationOnce(async () => {
    active.mockReturnValue(false)
    return { purchases: [proof] }
  })
  expect(await store.refresh()).toBeNull()
  expect(request).not.toHaveBeenCalled()
  active.mockReturnValue(true)
  request.mockImplementationOnce(async () => {
    active.mockReturnValue(false)
    return { status: 'granted' }
  })
  expect(await store.refresh()).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  expect(bridge.finishTransaction).not.toHaveBeenCalled()
})
