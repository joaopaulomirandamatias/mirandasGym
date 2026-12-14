import { useEffect, useState } from 'react'
import { api } from './api.js'
import { getChannel } from './channel.js'
import { MOBILE } from './mobile.js'

export const GOOGLE_PLAY_ENDPOINT = '/api/billing/store/google-play'
const PRODUCT = /^[a-z0-9][a-z0-9._-]{0,149}$/
const ACCOUNT = /^[A-Za-z0-9_-]{43}$/
const TOKEN = /^[A-Za-z0-9._~+/=\-]{8,4096}$/

export function useGooglePlayStoreAvailable(config) {
  const offered = config?.billing?.googlePlayStorePilot === true
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    let live = true
    setAvailable(false)
    if (offered) void googlePlayBridge(config).then(bridge => { if (live) setAvailable(!!bridge) })
    return () => { live = false }
  }, [offered])
  return offered && available
}

export async function googlePlayBridge(config) {
  if (!MOBILE || config?.billing?.googlePlayStorePilot !== true) return null
  try {
    const { Capacitor, registerPlugin } = await import('@capacitor/core')
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android' ||
        !Capacitor.isPluginAvailable('BuddyPlayBilling') || await getChannel() !== 'play') return null
    const bridge = registerPlugin('BuddyPlayBilling')
    return (await bridge.availability()).available === true ? bridge : null
  } catch { return null }
}

export async function loadPlayProducts(request = api) {
  const data = await request(GOOGLE_PLAY_ENDPOINT, { cache: 'no-store' })
  if (data?.testOnly !== true || typeof data.obfuscatedAccountId !== 'string' || !ACCOUNT.test(data.obfuscatedAccountId) ||
      !Array.isArray(data.products) || data.products.length > 12) throw new Error('invalid Google Play catalog')
  const configured = new Map()
  for (const item of data.products) {
    if (typeof item?.productId !== 'string' || !PRODUCT.test(item.productId) || configured.has(item.productId) ||
        !Number.isSafeInteger(item.credits) || item.credits < 1 || item.credits > 100000) throw new Error('invalid Google Play product')
    configured.set(item.productId, item.credits)
  }
  return { accountId: data.obfuscatedAccountId, creditsByProduct: configured }
}

export async function loadPlayCatalog(bridge, request = api) {
  const { accountId, creditsByProduct } = await loadPlayProducts(request)
  const productIds = [...creditsByProduct.keys()]
  const scope = { accountId, productIds }
  let products
  try { products = productIds.length ? (await bridge.queryProducts({ productIds })).products : [] }
  catch { return { ...scope, offers: [], offersUnavailable: true } }
  if (!Array.isArray(products)) throw new Error('invalid Google Play offers')
  const seen = new Set()
  const offers = products.flatMap(offer => {
    if (!creditsByProduct.has(offer?.productId) || seen.has(offer.productId) || typeof offer.title !== 'string' || !offer.title.trim() ||
        typeof offer.formattedPrice !== 'string' || !offer.formattedPrice.trim() || !/^[A-Z]{3}$/.test(offer.currencyCode) ||
        typeof offer.priceMicros !== 'string' || !/^[1-9][0-9]{0,18}$/.test(offer.priceMicros)) return []
    seen.add(offer.productId)
    const { productId, title, formattedPrice, currencyCode, priceMicros } = offer
    return [{ productId, title, formattedPrice, currencyCode, priceMicros, credits: creditsByProduct.get(productId) }]
  })
  return { ...scope, offers }
}

const resultWith = () => ({ pending: 0, retry: 0, granted: 0, revoked: 0, rejected: 0 })

export function playPurchaseRecovery({ bridge, accountId, productIds, active, request = api }) {
  const allowed = new Set(productIds)
  const waiting = new Map()
  const complete = new Set()
  let current

  async function check() {
    if (!active()) return null
    const { purchases } = await bridge.queryPurchases({ obfuscatedAccountId: accountId })
    if (!active()) return null
    if (!Array.isArray(purchases)) throw new Error('invalid owned Google Play products')
    const owned = new Set()
    for (const item of purchases) {
      const { state, productId, purchaseToken } = item || {}
      if (!allowed.has(productId) || typeof purchaseToken !== 'string' || !TOKEN.test(purchaseToken) ||
          !['purchased', 'pending'].includes(state) || complete.has(purchaseToken)) continue
      owned.add(purchaseToken)
      const last = waiting.get(purchaseToken)
      if (!last || last.state !== state) waiting.set(purchaseToken, { state, productId, disposition: 'verify' })
    }
    const outcome = resultWith()
    for (const [purchaseToken, record] of waiting) {
      if (!active()) return null
      if (!owned.has(purchaseToken) && record.disposition === 'pending') {
        waiting.delete(purchaseToken)
        continue
      }
      if (record.disposition === 'pending' && record.state === 'pending') {
        outcome.pending++
        continue
      }
      try {
        const result = await request(`${GOOGLE_PLAY_ENDPOINT}/purchases`, { method: 'POST',
          body: JSON.stringify({ productId: record.productId, purchaseToken }) })
        if (!active()) return null
        if (result?.status === 'pending') {
          record.disposition = 'pending'
          outcome.pending++
          continue
        }
        if (result?.status === 'granted' && Number.isSafeInteger(result.credits) && result.credits > 0) outcome.granted += result.credits
        else if (result?.status === 'revoked') outcome.revoked++
        else throw new Error('unknown Google Play purchase status')
        complete.add(purchaseToken)
        waiting.delete(purchaseToken)
      } catch (error) {
        if (!active()) return null
        if (error?.status === 400) {
          outcome.rejected++
          complete.add(purchaseToken)
          waiting.delete(purchaseToken)
        } else {
          // Retain an uncertain receipt even if the Play query no longer shows it. The server
          // may already have consumed it and can safely return the existing grant on replay.
          record.disposition = 'retry'
          outcome.retry++
        }
      }
    }
    return outcome
  }

  return { refresh: () => (current ||= check().finally(() => { current = null })),
    rememberProducts: ids => ids.forEach(id => allowed.add(id)) }
}
