import { useEffect, useState } from 'react'
import { api } from './api.js'
import { BUDBOOST_SERVER } from './budboost.js'
import { MOBILE } from './mobile.js'

const ENDPOINT = '/api/billing/store/apple'
const PRODUCT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TRANSACTION = /^[1-9][0-9]{0,19}$/
const JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/
const TERMINAL = new Set(['granted', 'revoked'])
const uuid = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
export const appleStoreOffered = config => config?.billing?.appleStorePilot === true

export function newAppleStoreSession() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function useAppleStoreAvailable(config) {
  const offered = MOBILE && !!BUDBOOST_SERVER && appleStoreOffered(config)
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!offered) return
    let live = true
    let confirmed = false
    let checking = false
    let retry = false

    async function check() {
      if (!live || confirmed || navigator.onLine === false) return
      // Visibility and network recovery can fire while the first native probe is still settling.
      if (checking) { retry = true; return }
      checking = true
      try {
        const bridge = await appleStoreBridge(config)
        if (live && bridge) {
          confirmed = true
          setAvailable(true)
        }
      } finally {
        checking = false
        if (retry) { retry = false; void check() }
      }
    }

    const visible = () => { if (document.visibilityState === 'visible') void check() }
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', visible)
    void check()
    return () => {
      live = false
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [offered])
  return offered && available
}

export async function appleStoreBridge(config) {
  if (!MOBILE || !BUDBOOST_SERVER || !appleStoreOffered(config)) return null
  try {
    const { Capacitor, registerPlugin } = await import('@capacitor/core')
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'ios' ||
        !Capacitor.isPluginAvailable('BuddyAppleStore')) return null
    const bridge = registerPlugin('BuddyAppleStore')
    return (await bridge.availability()).available === true ? bridge : null
  } catch { return null }
}

export async function loadAppleCatalog(bridge, request = api) {
  const data = await request(`${ENDPOINT}/products`, { cache: 'no-store' })
  const appAccountToken = uuid(data?.appAccountToken)
  if (data?.mode !== 'sandbox' || !appAccountToken ||
      !Array.isArray(data.products) || data.products.length > 12) throw new Error('Invalid Apple Store catalog')
  const configured = new Map()
  for (const item of data.products) {
    if (typeof item?.productId !== 'string' || !PRODUCT.test(item.productId) ||
        configured.has(item.productId) || !Number.isSafeInteger(item.credits) ||
        item.credits < 1 || item.credits > 100_000) throw new Error('Invalid Apple Store product')
    configured.set(item.productId, item.credits)
  }
  const productIds = [...configured.keys()]
  const { recoveryProductIds: historical = [] } = data
  if (!Array.isArray(historical) || historical.length > 48 ||
      historical.some(id => typeof id !== 'string' || !PRODUCT.test(id))) throw new Error('Invalid Apple Store recovery products')
  const recoveryProductIds = [...new Set(historical.filter(id => !configured.has(id)))]
  const scope = { appAccountToken, productIds, recoveryProductIds }
  try {
    const products = productIds.length ? (await bridge.queryProducts({ productIds })).products : []
    if (!Array.isArray(products)) throw new Error('Invalid native Apple Store products')
    const remaining = new Map(configured)
    const offers = []
    for (const offer of products) {
      if (!remaining.has(offer?.productId) || typeof offer.title !== 'string' || !offer.title.trim() ||
          typeof offer.displayPrice !== 'string' || !offer.displayPrice.trim()) continue
      const { productId, title, displayPrice } = offer
      offers.push({ productId, title, displayPrice, credits: remaining.get(productId) })
      remaining.delete(productId)
    }
    return { ...scope, offers, offersUnavailable: remaining.size > 0 }
  } catch {
    // We still have the account scope needed to process earlier purchases.
    return { ...scope, offers: [], offersUnavailable: true }
  }
}

export function applePurchaseRecovery({ bridge, sessionId, appAccountToken, productIds, recoveryProductIds = [], active, request = api }) {
  const scope = { sessionId, appAccountToken }
  const allowed = new Set([...productIds, ...recoveryProductIds])
  const verified = new Map()
  let current

  async function check() {
    if (!active()) return null
    const { purchases } = await bridge.queryUnfinished({ ...scope, productIds, recoveryProductIds })
    if (!active()) return null
    if (!Array.isArray(purchases)) throw new Error('Invalid unfinished Apple Store purchases')
    const seen = new Set()
    const outcome = { granted: 0, revoked: 0, retry: 0, rejected: 0 }
    for (const item of purchases) {
      const { transactionId, productId, signedTransactionInfo } = item || {}
      if (uuid(item?.appAccountToken) !== appAccountToken || !allowed.has(productId) || seen.has(transactionId) ||
          typeof transactionId !== 'string' || !TRANSACTION.test(transactionId) ||
          typeof signedTransactionInfo !== 'string' || signedTransactionInfo.length > 62_000 || !JWS.test(signedTransactionInfo)) continue
      seen.add(transactionId)
      if (!active()) return null
      let record = verified.get(transactionId)
      if (record?.signedTransactionInfo !== signedTransactionInfo) record = null
      try {
        if (!record) {
          const result = await request(`${ENDPOINT}/purchase`, { method: 'POST', body: JSON.stringify({ signedTransactionInfo }) })
          if (!active()) return null
          if (!TERMINAL.has(result?.status)) throw new Error('Unknown Apple Store purchase status')
          record = { status: result.status, signedTransactionInfo }
          // A reversal can make an unfinished revoked purchase eligible for its first grant.
          if (record.status === 'granted') verified.set(transactionId, record)
          else verified.delete(transactionId)
          outcome[record.status]++
        }
        if (!active()) return null
        await bridge.finishTransaction({ ...scope, transactionId, ...record })
        if (!active()) return null
      } catch (error) {
        if (!active()) return null
        if (!record && error?.status === 400) outcome.rejected++
        else outcome.retry++
      }
    }
    for (const id of verified.keys()) if (!seen.has(id)) verified.delete(id)
    return outcome
  }

  return { refresh: () => (current ||= check().finally(() => { current = null })) }
}
