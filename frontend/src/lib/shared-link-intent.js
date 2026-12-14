// One pending share per tab. The value survives a browser sign-in round trip.
const KEY = 'budboost_shared_link'
let fallback

function current() {
  if (fallback !== undefined) return fallback
  try { return JSON.parse(sessionStorage.getItem(KEY) || 'null') } catch { return null }
}

export function pendingSharedLink(kind) {
  const link = current()
  return link?.kind === kind && typeof link.value === 'string' ? link.value : null
}

export function rememberSharedLink(kind, value) {
  const link = { kind, value }
  try {
    sessionStorage.setItem(KEY, JSON.stringify(link))
    fallback = undefined
  } catch { fallback = link }
}

export function clearSharedLink(kind) {
  if (pendingSharedLink(kind) === null) return
  try {
    sessionStorage.removeItem(KEY)
    fallback = undefined
  } catch { fallback = null }
}
