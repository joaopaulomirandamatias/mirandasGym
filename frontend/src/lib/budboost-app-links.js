import { BUDBOOST_ORIGIN } from './brand.js'

const CHALLENGE_PATH = '/abrir/desafios'
const ROUTINE_PATH = '/abrir/rotina'
const INVITE_CODE = /^[A-Za-z0-9_-]{22}$/
export const ROUTINE_PAYLOAD_LIMIT = 16000
const PAYLOAD = /^\d{1,4}\.[a-z]\.[A-Za-z0-9_-]+$/

export const validRoutinePayload = value => typeof value === 'string' && value.length <= ROUTINE_PAYLOAD_LIMIT && PAYLOAD.test(value)
const validInvite = value => typeof value === 'string' && INVITE_CODE.test(value)

export const challengeInvitePath = code => '/desafios?convite=' + code

export function budboostAppLink(kind, value) {
  if (kind === 'challenge' && validInvite(value)) return BUDBOOST_ORIGIN + CHALLENGE_PATH + '#' + challengeInvitePath(value)
  if (kind === 'routine' && validRoutinePayload(value)) return BUDBOOST_ORIGIN + ROUTINE_PATH + '#/r/' + value
  return null
}

export function budboostAppLinkFromUrl(raw) {
  if (typeof raw !== 'string' || raw.length > ROUTINE_PAYLOAD_LIMIT + 100) return null
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.origin !== BUDBOOST_ORIGIN || url.username || url.password || url.search || url.href !== raw) return null
  if (url.pathname === CHALLENGE_PATH) {
    const code = /^#\/desafios\?convite=([A-Za-z0-9_-]{22})$/.exec(url.hash)?.[1]
    if (code && raw === budboostAppLink('challenge', code)) return { kind: 'challenge', code }
  }
  if (url.pathname === ROUTINE_PATH && url.hash.startsWith('#/r/')) {
    const payload = url.hash.slice(4)
    if (raw === budboostAppLink('routine', payload)) return { kind: 'routine', payload }
  }
  return null
}

// Capacitor can report a cold link through both the retained event and getLaunchUrl.
export function listenForAppLinks(app, open) {
  let active = true
  let subscription
  let handledEvent = false
  let previous
  function receive(url) {
    if (!active || typeof url !== 'string' || !url) return false
    const at = Date.now()
    if (previous?.url === url && at - previous.at < 5000) return true
    if (!open(url)) return false
    previous = { url, at }
    return true
  }
  Promise.resolve().then(() => app.addListener('appUrlOpen', event => {
    if (receive(event?.url)) handledEvent = true
  })).then(handle => {
    if (active) subscription = handle
    else return handle?.remove?.()
  }).catch(() => {})
  Promise.resolve().then(() => app.getLaunchUrl?.()).then(result => {
    if (!handledEvent) receive(result?.url)
  }).catch(() => {})
  return () => {
    active = false
    Promise.resolve().then(() => subscription?.remove?.()).catch(() => {})
  }
}
