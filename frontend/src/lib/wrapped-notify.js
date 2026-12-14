// The one December notification on the phones (Your year in openGym, lib/wrapped.js): a local
// notification the app plans for itself, Dec 1 at 18:00 on the phone's clock, the next time it is
// opened before then. No server is involved, so it works the same with or without one. The app
// never asks for permission for it: with notifications off there is the Home card and nothing else.
// A planned one is remembered in the profile (S.wrapped.phone = the year), which also tells a
// server not to send its web push on top (api/wrapped.js), and taken back when the switch in
// Settings → Notifications goes off.
import { MOBILE } from './mobile.js'
import { notificationPlan, wrappedOf, wrappedNow, NOTIFY_ID, NOTIFY_HOUR } from './wrapped.js'
import { planHistoryWindow } from './plan-history-access.js'
import { t } from './i18n-core.js'
import { WRAPPED_PUSH } from './wrapped-copy.js'
import { withoutAlarmPrompt } from './exact-alarm.js'
import { sha256HexJs } from './sha256.js'

// Sent only to the local notification bridge. Keep account IDs and server addresses out of it.
export function wrappedNotificationOwner(uid, server) {
  return sha256HexJs(new TextEncoder().encode(JSON.stringify(['wrapped-notification', uid, server])))
}

/** The notification itself, for `year`, at `at`. */
export function wrappedNotification(year, at, owner) {
  return {
    id: NOTIFY_ID,
    title: t(WRAPPED_PUSH.title, String(year)),
    body: t(WRAPPED_PUSH.body),
    schedule: { at, allowWhileIdle: true },
    extra: { wrapped: year, wrappedOwner: owner },
  }
}

const pendingWrapped = async L => (await L.getPending()).notifications.find(n => n.id === NOTIFY_ID)
const removeWrappedNotification = L => L.cancel({ notifications: [{ id: NOTIFY_ID }] })
let queue = Promise.resolve()
let newest = 0

function canNotifyAt(access, at) {
  if (planHistoryWindow(access)) return false
  return access?.tier !== 'essential' || (Number.isFinite(access.expiresAt) && access.expiresAt > at.getTime())
}

async function applyNotification({ owner, access, readProfile, update, current }) {
  try {
    if (!current()) return 'none'
    const { LocalNotifications } = await import('@capacitor/local-notifications')
    if (!current()) return 'none'
    const granted = (await LocalNotifications.checkPermissions()).display === 'granted'
    const S = readProfile()
    if (!current() || !S) return 'none'
    const now = wrappedNow()
    const plan = notificationPlan(S, now, { granted })
    // Check entitlement for the original time even if the app no longer has permission
    // to schedule: this device may already hold a notice for the profile.
    const at = plan.at ?? new Date(now.getFullYear(), 11, 1, NOTIFY_HOUR)
    const cancel = plan.action === 'cancel' || !canNotifyAt(access, at)
    if (!cancel && plan.action === 'none') return 'none'
    const pending = await pendingWrapped(LocalNotifications)
    if (!current()) return 'none'
    const previousOwner = pending?.extra?.wrappedOwner
    if (cancel) {
      if (previousOwner !== owner) return 'none'
      await removeWrappedNotification(LocalNotifications)
      if (current() && wrappedOf(readProfile()).phone != null) update(s => { s.wrapped = { ...wrappedOf(s), phone: null } })
      return 'cancel'
    }
    // A confirmed profile may renew a legacy Wrapped notice, which had only the year in extra.
    const legacy = previousOwner === undefined && Number.isInteger(pending?.extra?.wrapped)
    if (pending && previousOwner !== owner && !legacy) return 'none'
    const notifications = await withoutAlarmPrompt(LocalNotifications, [wrappedNotification(plan.year, plan.at, owner)])
    if (!current() || wrappedNow() >= plan.at) return 'none'
    await LocalNotifications.schedule({ notifications })
    // If the account changed during scheduling, remove this notice before any new request
    // can reuse its ID. Only the same profile may receive the marker for a successful schedule.
    const after = readProfile()
    if (!after) {
      if ((await pendingWrapped(LocalNotifications))?.extra?.wrappedOwner === owner) await removeWrappedNotification(LocalNotifications)
    } else if (current() && wrappedOf(after).phone !== plan.year) update(s => { s.wrapped = { ...wrappedOf(s), phone: plan.year } })
    return 'schedule'
  } catch (e) { return 'none' }
}

/**
 * Only the latest request may start a bridge operation. If one has already started, the queue
 * keeps replacements and opt-outs in order. `readProfile` returns null after a session change.
 */
export function syncWrappedNotification({ owner, access, readProfile, update, isCurrent }) {
  if (!MOBILE) return Promise.resolve('none')
  const version = ++newest
  const current = () => version === newest && isCurrent()
  const result = queue.then(() => applyNotification({ owner, access, readProfile, update, current }))
  queue = result
  return result
}

/** Calls cb(year) when the December notification is tapped. Returns a function that stops listening. */
export function onWrappedNotificationOpen(owner, cb) {
  if (!MOBILE) return () => {}
  let handle = null
  let gone = false
  import('@capacitor/local-notifications').then(({ LocalNotifications }) =>
    Promise.resolve(LocalNotifications.addListener('localNotificationActionPerformed', e => {
      const n = e?.notification
      if (gone || e?.actionId === 'dismiss' || n?.id !== NOTIFY_ID || n.extra?.wrappedOwner !== owner) return
      const year = Number(n?.extra?.wrapped)
      if (Number.isInteger(year)) cb(year)
    })).then(h => { if (gone) h?.remove?.(); else handle = h })
  ).catch(() => {})
  return () => { gone = true; try { handle?.remove?.() } catch (e) { /* gone already */ } }
}
