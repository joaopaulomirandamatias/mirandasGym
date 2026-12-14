import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GOOGLE_PLAY_ENDPOINT, googlePlayBridge, loadPlayCatalog, playPurchaseRecovery } from './google-play-store.js'

const fake = vi.hoisted(() => ({ mobile: true, native: true, platform: 'android', available: true, channel: 'play', plugin: {}, register: vi.fn() }))
vi.mock('./mobile.js', () => ({ get MOBILE() { return fake.mobile } }))
vi.mock('./api.js', () => ({ api: vi.fn() }))
vi.mock('./channel.js', () => ({ getChannel: async () => fake.channel }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => fake.native, getPlatform: () => fake.platform,
  isPluginAvailable: () => fake.available }, registerPlugin: fake.register }))

const pilot = { billing: { googlePlayStorePilot: true } }
const accountId = 'q'.repeat(43)
const id = 'budboost.credit.test'
const item = (productId = id) => ({ productId, title: 'Recarga Play', formattedPrice: '€ 8,26', currencyCode: 'EUR', priceMicros: '8260000' })
const pending = (purchaseToken = 'token-pending-real', productId = id) => ({ productId, purchaseToken, state: 'pending' })
const bought = (purchaseToken = 'token-pending-real') => ({ ...pending(purchaseToken), state: 'purchased' })

beforeEach(() => {
  Object.assign(fake, { mobile: true, native: true, platform: 'android', available: true, channel: 'play', plugin: { availability: vi.fn().mockResolvedValue({ available: true }) } })
  fake.register.mockReset().mockImplementation(() => fake.plugin)
})

describe('Google Play store gating and package offers', () => {
  it('only loads the installed Play variant with explicit server pilot authorization', async () => {
    expect(await googlePlayBridge({})).toBeNull()
    fake.mobile = false
    expect(await googlePlayBridge(pilot)).toBeNull()
    fake.mobile = true
    fake.native = false
    expect(await googlePlayBridge(pilot)).toBeNull()
    fake.native = true
    fake.platform = 'ios'
    expect(await googlePlayBridge(pilot)).toBeNull()
    fake.platform = 'android'
    fake.channel = 'fdroid'
    expect(await googlePlayBridge(pilot)).toBeNull()
    fake.channel = 'sideload'
    expect(await googlePlayBridge(pilot)).toBeNull()
    fake.channel = 'play'
    fake.available = false
    expect(await googlePlayBridge(pilot)).toBeNull()
    expect(fake.register).not.toHaveBeenCalled()
    fake.available = true
    fake.plugin.availability.mockResolvedValueOnce({ available: false })
    expect(await googlePlayBridge(pilot)).toBeNull()
    expect(await googlePlayBridge(pilot)).toBe(fake.plugin)
    expect(fake.register).toHaveBeenLastCalledWith('BuddyPlayBilling')
  })

  it('joins the authenticated pack with its localized Play quote and drops unlisted items', async () => {
    const request = vi.fn().mockResolvedValue({ testOnly: true, obfuscatedAccountId: accountId, products: [{ productId: id, credits: 7 }] })
    const bridge = { queryProducts: vi.fn().mockResolvedValue({ products: [item(), item('foreign.credits'), item()] }) }
    expect(await loadPlayCatalog(bridge, request)).toEqual({ accountId, productIds: [id], offers: [{ ...item(), credits: 7 }] })
    expect(request).toHaveBeenCalledWith(GOOGLE_PLAY_ENDPOINT, { cache: 'no-store' })
    expect(bridge.queryProducts).toHaveBeenCalledWith({ productIds: [id] })
    bridge.queryProducts.mockRejectedValueOnce(new Error('no connection'))
    expect(await loadPlayCatalog(bridge, request)).toEqual({ accountId, productIds: [id], offers: [], offersUnavailable: true })
  })
})

describe('Google Play purchase recovery', () => {
  it('tracks pending payment once and retries the same receipt when Play reports payment', async () => {
    const request = vi.fn().mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'granted', credits: 7 })
    const bridge = { queryPurchases: vi.fn().mockResolvedValueOnce({ purchases: [pending(), pending('foreign-purchase-token', 'foreign')] })
      .mockResolvedValueOnce({ purchases: [pending()] }).mockResolvedValue({ purchases: [bought()] }) }
    const recovery = playPurchaseRecovery({ bridge, accountId, productIds: [id], active: () => true, request })
    expect(await recovery.refresh()).toMatchObject({ pending: 1, granted: 0 })
    expect(await recovery.refresh()).toMatchObject({ pending: 1, granted: 0 })
    expect(request).toHaveBeenCalledOnce()
    expect(await recovery.refresh()).toMatchObject({ pending: 0, granted: 7 })
    expect(await recovery.refresh()).toMatchObject({ granted: 0 })
    const payload = { method: 'POST', body: JSON.stringify({ productId: id, purchaseToken: 'token-pending-real' }) }
    expect(request.mock.calls).toEqual(Array(2).fill([`${GOOGLE_PLAY_ENDPOINT}/purchases`, payload]))
    expect(bridge.queryPurchases).toHaveBeenCalledWith({ obfuscatedAccountId: accountId })
  })

  it('retains a receipt across network failure even if Play has consumed it before the next query', async () => {
    const bridge = { queryPurchases: vi.fn().mockResolvedValueOnce({ purchases: [bought()] }).mockResolvedValue({ purchases: [] }) }
    const request = vi.fn().mockRejectedValueOnce(new Error('network fixture')).mockResolvedValueOnce({ status: 'granted', credits: 7 })
    const recovery = playPurchaseRecovery({ bridge, accountId, productIds: [id], active: () => true, request })
    const first = recovery.refresh()
    expect(recovery.refresh()).toBe(first)
    expect(await first).toMatchObject({ retry: 1, granted: 0 })
    expect(await recovery.refresh()).toMatchObject({ retry: 0, granted: 7 })
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1])
  })

  it('stops before contacting the API when the user session changes during a Play query', async () => {
    let deliver
    let active = true
    const bridge = { queryPurchases: vi.fn().mockImplementation(() => new Promise(resolve => { deliver = resolve })) }
    const request = vi.fn()
    const recovery = playPurchaseRecovery({ bridge, accountId, productIds: [id], active: () => active, request })
    const first = recovery.refresh()
    active = false
    deliver({ purchases: [bought()] })
    expect(await first).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

  it('does not repeatedly send a rejected or revoked receipt and clears a vanished pending purchase', async () => {
    const bridge = { queryPurchases: vi.fn().mockResolvedValueOnce({ purchases: [bought('token-to-reject'), bought('token-to-revoke'), pending()] })
      .mockResolvedValue({ purchases: [bought('token-to-reject'), bought('token-to-revoke')] }) }
    const request = vi.fn().mockRejectedValueOnce({ status: 400 }).mockResolvedValueOnce({ status: 'revoked' }).mockResolvedValueOnce({ status: 'pending' })
    const recovery = playPurchaseRecovery({ bridge, accountId, productIds: [id], active: () => true, request })
    expect(await recovery.refresh()).toMatchObject({ rejected: 1, revoked: 1, pending: 1 })
    expect(await recovery.refresh()).toEqual({ rejected: 0, revoked: 0, pending: 0, granted: 0, retry: 0 })
    expect(request).toHaveBeenCalledTimes(3)
  })
})
