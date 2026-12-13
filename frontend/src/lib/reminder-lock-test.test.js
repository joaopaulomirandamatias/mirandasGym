import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cancelNativeReminderLockTest, scheduleNativeReminderLockTest } from './reminder-lock-test.js'

const mocks = vi.hoisted(() => ({
  nativePlatform: vi.fn(), isPluginAvailable: vi.fn(),
  permissions: vi.fn(), request: vi.fn(), exact: vi.fn(),
  cancel: vi.fn(), schedule: vi.fn(), getByIds: vi.fn(),
}))
vi.mock('./mobile.js', () => ({ nativePlatform: mocks.nativePlatform }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isPluginAvailable: mocks.isPluginAvailable } }))
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications: {
  checkPermissions: mocks.permissions, requestPermissions: mocks.request, checkExactNotificationSetting: mocks.exact,
  cancel: mocks.cancel, schedule: mocks.schedule, getByIds: mocks.getByIds,
} }))

const now = Date.UTC(2026, 11, 13, 22)
const id = 880001
const scheduledAt = now + 20_000
const testNotice = { notifications: [{ id }] }

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  mocks.nativePlatform.mockResolvedValue('ios')
  mocks.isPluginAvailable.mockReturnValue(true)
  mocks.permissions.mockResolvedValue({ display: 'granted' })
  mocks.request.mockResolvedValue({ display: 'granted' })
  mocks.exact.mockResolvedValue({ exact_alarm: 'denied' })
  mocks.cancel.mockResolvedValue(undefined)
  mocks.schedule.mockResolvedValue(testNotice)
  mocks.getByIds.mockImplementation(async () => {
    const { notifications } = mocks.schedule.mock.lastCall[0]
    return { notifications: notifications.map(({ id, schedule }) => ({ id, schedule: { at: schedule.at.toISOString() } })) }
  })
})

afterEach(() => vi.useRealTimers())

it('schedules a generic test in iOS and confirms it in the native queue', async () => {
  await expect(scheduleNativeReminderLockTest()).resolves.toEqual({ scheduledAt, exact: true })
  expect(mocks.isPluginAvailable).toHaveBeenCalledWith('LocalNotifications')
  expect(mocks.request).not.toHaveBeenCalled()
  expect(mocks.exact).not.toHaveBeenCalled()
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(testNotice)
  expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith({ notifications: [{
    id, title: 'BudBoost', body: 'Lembrete de teste do BudBoost', schedule: { at: new Date(scheduledAt), allowWhileIdle: true },
  }] })
  expect(mocks.getByIds).toHaveBeenCalledExactlyOnceWith({ ids: [id] })
})

it.each([
  ['granted', undefined, true],
  ['denied', undefined, false],
  ['granted', { code: 'OS-PLUG-LNOT-0017' }, false],
])('reflects the Android alarm setting %s and scheduling warning %j', async (setting, warning, exact) => {
  mocks.nativePlatform.mockResolvedValue('android')
  mocks.exact.mockResolvedValue({ exact_alarm: setting })
  mocks.schedule.mockResolvedValue({ ...testNotice, warning })
  await expect(scheduleNativeReminderLockTest()).resolves.toEqual({ scheduledAt, exact })
  expect(mocks.exact).toHaveBeenCalledTimes(1)
  expect(mocks.getByIds).not.toHaveBeenCalled()
  expect(mocks.schedule.mock.calls[0][0].notifications[0].isExactNotification).toBe(setting === 'granted')
})

it('uses a new 20-second window once the requested notification permission is granted', async () => {
  mocks.permissions.mockResolvedValue({ display: 'prompt' })
  mocks.request.mockImplementation(async () => {
    vi.setSystemTime(now + 50_000)
    return { display: 'granted' }
  })
  await expect(scheduleNativeReminderLockTest()).resolves.toEqual({ scheduledAt: now + 70_000, exact: true })
  expect(mocks.request).toHaveBeenCalledTimes(1)
})

it('does not submit an alarm when notification permission is refused', async () => {
  mocks.permissions.mockResolvedValueOnce({ display: 'prompt-with-rationale' }).mockResolvedValueOnce({ display: 'denied' })
  mocks.request.mockResolvedValue({ display: 'denied' })
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-permission' })
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-permission' })
  expect(mocks.request).toHaveBeenCalledTimes(1)
  expect(mocks.cancel).not.toHaveBeenCalled()
  expect(mocks.schedule).not.toHaveBeenCalled()
})

it('rejects calls outside the native shell or without its notification bridge', async () => {
  mocks.nativePlatform.mockResolvedValueOnce(null)
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-unavailable' })
  expect(mocks.isPluginAvailable).not.toHaveBeenCalled()

  mocks.isPluginAvailable.mockReturnValue(false)
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-unavailable' })
  await expect(cancelNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-unavailable' })
  expect(mocks.permissions).not.toHaveBeenCalled()
  expect(mocks.cancel).not.toHaveBeenCalled()
})

it('does not confirm an ID missing from the bridge result or an older iOS test', async () => {
  mocks.schedule.mockResolvedValueOnce({ notifications: [{ id: 1000 }] })
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-failed' })
  expect(mocks.getByIds).not.toHaveBeenCalled()

  mocks.getByIds.mockResolvedValueOnce({ notifications: [] }).mockResolvedValueOnce({
    notifications: [{ id, schedule: { at: new Date(now - 60_000).toISOString() } }],
  })
  await expect(scheduleNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-failed' })
  mocks.getByIds.mockResolvedValueOnce({ notifications: [] })
  await expect(scheduleNativeReminderLockTest()).resolves.toEqual({ scheduledAt, exact: true })
})

it('serializes a cancel and replacement behind a schedule already in flight', async () => {
  let release
  let signalStarted
  const events = []
  const started = new Promise(resolve => { signalStarted = resolve })
  mocks.schedule.mockImplementationOnce(() => {
    events.push('first schedule')
    return new Promise(resolve => { release = resolve; signalStarted() })
  }).mockImplementation(async () => { events.push('replacement scheduled'); return testNotice })
  mocks.cancel.mockImplementation(async () => { events.push('cancel') })

  const first = scheduleNativeReminderLockTest()
  await started
  const cancelled = cancelNativeReminderLockTest()
  const replacement = scheduleNativeReminderLockTest()
  expect(events).toEqual(['cancel', 'first schedule'])
  release(testNotice)
  await expect(Promise.all([first, cancelled, replacement])).resolves.toEqual([
    { scheduledAt, exact: true }, undefined, { scheduledAt, exact: true },
  ])
  expect(events).toEqual(['cancel', 'first schedule', 'cancel', 'cancel', 'replacement scheduled'])
  expect(mocks.cancel.mock.calls).toEqual([[testNotice], [testNotice], [testNotice]])
})

it('can cancel only the test without asking for permissions and reports native failures', async () => {
  mocks.cancel.mockRejectedValueOnce(new Error('rejected'))
  await expect(cancelNativeReminderLockTest()).rejects.toMatchObject({ code: 'lock-test-failed' })
  await expect(cancelNativeReminderLockTest()).resolves.toBeUndefined()
  expect(mocks.cancel.mock.calls).toEqual([[testNotice], [testNotice]])
  expect(mocks.permissions).not.toHaveBeenCalled()
  expect(mocks.request).not.toHaveBeenCalled()
  expect(mocks.schedule).not.toHaveBeenCalled()
})
