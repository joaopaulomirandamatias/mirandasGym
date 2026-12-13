import { withoutAlarmPrompt } from './exact-alarm.js'
import { nativePlatform } from './mobile.js'

// Reserved for the manual lock-screen test, outside the scheduled reminder ranges.
const NOTIFICATION_ID = 880001
const DELAY_MS = 20_000
const UNAVAILABLE = 'lock-test-unavailable'
const PERMISSION = 'lock-test-permission'
const FAILED = 'lock-test-failed'
let queue = Promise.resolve()

const failure = code => Object.assign(new Error(code), { code })
const testNotification = () => ({ notifications: [{ id: NOTIFICATION_ID }] })
const containsTest = (result, matches = () => true) => Array.isArray(result?.notifications) &&
  result.notifications.some(notification => notification?.id === NOTIFICATION_ID && matches(notification))

async function bridge() {
  const platform = await nativePlatform()
  if (!platform) throw failure(UNAVAILABLE)
  try {
    const { Capacitor } = await import('@capacitor/core')
    if (!Capacitor.isPluginAvailable('LocalNotifications')) throw failure(UNAVAILABLE)
    const { LocalNotifications } = await import('@capacitor/local-notifications')
    return { platform, notifications: LocalNotifications }
  } catch {
    throw failure(UNAVAILABLE)
  }
}

function serialize(action) {
  const pending = queue.then(async () => {
    const { platform, notifications } = await bridge()
    try {
      return await action(notifications, platform)
    } catch (error) {
      if (error?.code === 'UNIMPLEMENTED' || error?.code === 'UNAVAILABLE') throw failure(UNAVAILABLE)
      if (error?.code === PERMISSION || error?.code === 'OS-PLUG-LNOT-0005') throw failure(PERMISSION)
      throw failure(FAILED)
    }
  })
  queue = pending.catch(() => {})
  return pending
}

async function confirmIOSSchedule(notifications, scheduledAt) {
  // The bridge resolves before Notification Center finishes adding the request. Look up only
  // this ID and confirm the new time, since a previous test may still be visible as delivered.
  const at = Math.floor(scheduledAt / 1000)
  const matches = notice => Math.floor(Date.parse(notice.schedule?.at) / 1000) === at
  const check = async () => containsTest(await notifications.getByIds({ ids: [NOTIFICATION_ID] }), matches)
  if (await check()) return true
  await new Promise(resolve => setTimeout(resolve, 120))
  return check()
}

/** Call from the explicit test action in Settings. The result confirms scheduling on the device. */
export function scheduleNativeReminderLockTest() {
  return serialize(async (notifications, platform) => {
    let permission = (await notifications.checkPermissions())?.display
    if (permission === 'prompt' || permission === 'prompt-with-rationale') {
      permission = (await notifications.requestPermissions())?.display
    }
    if (permission !== 'granted') throw failure(PERMISSION)

    await notifications.cancel(testNotification())
    const notice = { id: NOTIFICATION_ID, title: 'BudBoost', body: 'Lembrete de teste do BudBoost' }
    if (platform === 'android') await withoutAlarmPrompt(notifications, [notice])
    const scheduledAt = Date.now() + DELAY_MS
    notice.schedule = { at: new Date(scheduledAt), allowWhileIdle: true }
    const result = await notifications.schedule({ notifications: [notice] })
    if (!containsTest(result) || (platform === 'ios' && !(await confirmIOSSchedule(notifications, scheduledAt)))) throw failure(FAILED)
    return { scheduledAt, exact: platform === 'ios' || (notice.isExactNotification === true && !result.warning) }
  })
}

export function cancelNativeReminderLockTest() {
  return serialize(async notifications => { await notifications.cancel(testNotification()) })
}
