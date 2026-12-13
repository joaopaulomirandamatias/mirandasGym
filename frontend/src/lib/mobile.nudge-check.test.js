import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

/* syncReminder hands what it scheduled to the background check (lib/nudge-check.js), and nothing
   once nothing is scheduled: the check follows the notifications, never the other way round. */
const mocks = vi.hoisted(() => {
  vi.stubEnv('VITE_MOBILE', '1')
  return { platform: 'android', perm: 'granted', cancel: vi.fn(), request: vi.fn(), schedule: vi.fn(), arm: vi.fn(), disarm: vi.fn() }
})
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => mocks.platform }, registerPlugin: () => ({}) }))
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    cancel: (...a) => mocks.cancel(...a),
    checkPermissions: async () => ({ display: mocks.perm }),
    requestPermissions: (...a) => mocks.request(...a),
    schedule: (...a) => mocks.schedule(...a),
  }
}))
vi.mock('./nudge-check.js', () => ({ armNudgeCheck: (...a) => mocks.arm(...a), disarmNudgeCheck: () => mocks.disarm() }))

import { syncReminder } from './mobile.js'
import { localTZ } from './format.js'

const S = reminder => ({ reminder, routines: [{ id: 'push', name: 'Push' }], week: { 0: ['push'], 1: ['push'], 2: ['push'], 3: ['push'], 4: ['push'], 5: ['push'], 6: ['push'] }, workouts: [] })

// Hold the next bridge call at a known point without relying on Vitest's polling interval.
// Release it even when an assertion fails, so the module's serial queue cannot leak into the next test.
function pauseNextCall(mock, respond) {
  const invoked = Promise.withResolvers()
  const paused = Promise.withResolvers()
  mock.mockImplementationOnce((...args) => {
    invoked.resolve()
    return paused.promise.then(() => respond(...args))
  })
  return {
    resume: paused.resolve,
    async untilInvoked(operations) {
      onTestFinished(async () => {
        paused.resolve()
        await Promise.all(operations)
      })
      await Promise.race([invoked.promise, operations[0].then(() => {
        throw new Error('Reminder sync completed before the expected bridge call')
      })])
    },
  }
}

afterAll(() => vi.unstubAllEnvs())
beforeEach(() => {
  mocks.platform = 'android'
  mocks.perm = 'granted'
  mocks.cancel.mockReset().mockResolvedValue(undefined)
  mocks.request.mockReset().mockImplementation(async () => ({ display: mocks.perm }))
  mocks.schedule.mockReset().mockResolvedValue(undefined)
  mocks.arm.mockReset().mockResolvedValue(true)
  mocks.disarm.mockReset().mockResolvedValue(true)
})

describe('syncReminder and the background check', () => {
  it('hands over exactly what it scheduled', async () => {
    const state = S({ on: true, nudge: true, time: '08:00' })
    expect(await syncReminder(state)).toBe(true)
    const scheduled = mocks.schedule.mock.calls[0][0].notifications
    expect(scheduled.length).toBeGreaterThan(0)
    expect(mocks.arm).toHaveBeenCalledWith(state, scheduled, expect.any(Number), localTZ())
  })
  it('disarms the check when reminders are off or permission is denied', async () => {
    await syncReminder(S({ on: false }))
    mocks.perm = 'denied'
    await syncReminder(S({ on: true, nudge: true, time: '08:00' }))
    expect(mocks.disarm).toHaveBeenCalledTimes(2)
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.schedule).not.toHaveBeenCalled()
  })
  it.each(['android', 'ios'])('on %s invalidates the older background check before replacing IDs', async platform => {
    mocks.platform = platform
    const state = S({ on: true, nudge: true, time: '08:00' })
    const invalidating = pauseNextCall(mocks.disarm, () => true)
    const replace = syncReminder(state)
    await invalidating.untilInvoked([replace])
    expect(mocks.disarm).toHaveBeenCalledExactlyOnceWith()
    expect(mocks.cancel).not.toHaveBeenCalled()
    expect(mocks.schedule).not.toHaveBeenCalled()

    invalidating.resume()
    await expect(replace).resolves.toBe(true)
    const scheduled = mocks.schedule.mock.calls[0][0].notifications
    expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(state, scheduled, expect.any(Number), localTZ())
    expect(mocks.cancel.mock.invocationCallOrder[0]).toBeLessThan(mocks.schedule.mock.invocationCallOrder[0])
    expect(mocks.schedule.mock.invocationCallOrder[0]).toBeLessThan(mocks.arm.mock.invocationCallOrder[0])
  })

  it.each(['android', 'ios'])('on %s removes reminders on browser takeover even when invalidation fails', async platform => {
    mocks.platform = platform
    mocks.disarm.mockResolvedValueOnce(false)
    const state = { ...S({ on: true, nudge: true, time: '08:00' }), reminderPolicy: { preferredBrowserId: 'workout-browser' } }
    expect(await syncReminder(state)).toBe(true)
    expect(mocks.disarm).toHaveBeenCalledExactlyOnceWith()
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    expect(mocks.schedule).not.toHaveBeenCalled()
  })

  it.each(['android', 'ios'])('on %s waits to reuse IDs after a failed invalidation', async platform => {
    mocks.platform = platform
    mocks.disarm.mockResolvedValueOnce(false)
    const state = S({ on: true, nudge: true, time: '08:00' })
    expect(await syncReminder(state)).toBe(false)
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    expect(mocks.schedule).not.toHaveBeenCalled()
    expect(mocks.arm).not.toHaveBeenCalled()

    expect(await syncReminder(state)).toBe(true)
    expect(mocks.disarm).toHaveBeenCalledTimes(2)
    expect(mocks.schedule).toHaveBeenCalledTimes(1)
    expect(mocks.arm).toHaveBeenCalledTimes(1)
  })
})

describe('local reminder policy', () => {
  const withCheckins = state => ({
    ...state, workouts: [{ d: '2026-12-04', routineId: 'push' }],
    checkinReminder: { on: true, time: '07:30', items: { weight: { every: 1, since: '2026-12-01' } } },
  })
  const quiet = (from, to) => ({ on: true, from, to, timeZone: localTZ() })
  const scheduled = () => mocks.schedule.mock.calls.at(-1)?.[0].notifications || []
  const kind = id => id >= 4000 ? 'checkin' : id >= 2000 ? 'nudge' : 'workout'

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 5, 7, 0))
  })
  afterEach(() => vi.useRealTimers())

  it.each(['android', 'ios'])('on %s checks only the notification actually scheduled when check-in is the sole enabled kind', async platform => {
    mocks.platform = platform
    const state = withCheckins(S({ on: false, nudge: false }))
    expect(await syncReminder(state)).toBe(true)
    expect(scheduled().length).toBeGreaterThan(0)
    expect(scheduled().every(n => kind(n.id) === 'checkin')).toBe(true)
    expect(mocks.arm).toHaveBeenLastCalledWith(state, scheduled(), expect.any(Number), localTZ())
  })

  it('blocks all three kinds across midnight and keeps alerts on the opening boundary', async () => {
    const state = withCheckins(S({ on: true, nudge: true, time: '08:00' }))
    await syncReminder(state)
    expect(new Set(scheduled().map(n => kind(n.id)))).toEqual(new Set(['workout', 'nudge', 'checkin']))
    mocks.schedule.mockClear()
    mocks.arm.mockClear()

    const muted = { ...state, reminderPolicy: { quiet: quiet('19:00', '09:00') } }
    expect(await syncReminder(muted)).toBe(true)
    expect(mocks.schedule).not.toHaveBeenCalled()
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.disarm).toHaveBeenCalledTimes(2)

    const morning = { ...muted, reminder: { ...muted.reminder, time: '09:00' } }
    await syncReminder(morning)
    expect(scheduled().length).toBeGreaterThan(0)
    expect(scheduled().every(n => kind(n.id) === 'workout' && n.schedule.at.getHours() === 9)).toBe(true)
    expect(mocks.arm).toHaveBeenLastCalledWith(morning, scheduled(), expect.any(Number), localTZ())
  })

  it('schedules only future alerts past a pause and restores future alerts on early resume', async () => {
    const state = withCheckins(S({ on: true, nudge: true, time: '08:00' }))
    const pauseUntil = new Date(2026, 11, 6, 8, 0).getTime()
    const paused = { ...state, reminderPolicy: { pauseUntil } }
    expect(await syncReminder(paused)).toBe(true)
    expect(scheduled().every(n => n.schedule.at.getTime() >= pauseUntil)).toBe(true)
    expect(scheduled().some(n => kind(n.id) === 'workout' && n.schedule.at.getTime() === pauseUntil)).toBe(true)
    expect(mocks.arm).toHaveBeenLastCalledWith(paused, scheduled(), expect.any(Number), localTZ())

    vi.setSystemTime(new Date(2026, 11, 5, 10, 0))
    await syncReminder({ ...state, reminderPolicy: { pauseUntil: null } })
    expect(scheduled().some(n => kind(n.id) === 'nudge' && n.schedule.at.getDate() === 5)).toBe(true)
    expect(scheduled().every(n => n.schedule.at.getTime() > Date.now())).toBe(true)
  })

  it('a synced preferred browser cancels all three local types and clearing it restores scheduling', async () => {
    const state = withCheckins(S({ on: true, nudge: true, time: '08:00' }))
    await syncReminder(state)
    const previous = scheduled().map(n => n.id)
    expect(new Set(previous.map(kind))).toEqual(new Set(['workout', 'nudge', 'checkin']))
    const browserOnly = { ...state, reminderPolicy: { preferredBrowserId: 'workout-browser' } }
    mocks.schedule.mockClear()
    mocks.arm.mockClear()
    mocks.perm = 'prompt'
    expect(await syncReminder(browserOnly, true)).toBe(true)
    expect(mocks.schedule).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.disarm).toHaveBeenCalledTimes(2)
    const cancelIds = mocks.cancel.mock.calls.at(-1)[0].notifications.map(n => n.id)
    expect(cancelIds).toEqual(expect.arrayContaining(previous))
    expect(cancelIds).not.toContain(42) // Rest timer
    expect(cancelIds).not.toContain(3000) // Gym geofence

    mocks.perm = 'granted'
    await syncReminder({ ...state, reminderPolicy: { preferredBrowserId: null } })
    expect(new Set(scheduled().map(n => kind(n.id)))).toEqual(new Set(['workout', 'nudge', 'checkin']))
  })

  it('uses the local weekday for each type, together with the silent window and temporary pause', async () => {
    const state = withCheckins(S({ on: true, nudge: true, time: '08:00' }))
    const days = { workoutDays: [0], nudgeDays: [6], checkinDays: [1] }
    await syncReminder({ ...state, reminderPolicy: days })
    const expectedDays = { workout: 0, nudge: 6, checkin: 1 }
    expect(new Set(scheduled().map(n => kind(n.id)))).toEqual(new Set(Object.keys(expectedDays)))
    expect(scheduled().every(n => n.schedule.at.getDay() === expectedDays[kind(n.id)])).toBe(true)

    const pauseUntil = new Date(2026, 11, 6, 8, 0).getTime()
    await syncReminder({ ...state, reminderPolicy: { ...days, quiet: quiet('07:00', '08:00'), pauseUntil } })
    expect(scheduled().length).toBeGreaterThan(0)
    expect(scheduled().every(n => kind(n.id) === 'workout' && n.schedule.at.getDay() === 0 && n.schedule.at.getTime() >= pauseUntil)).toBe(true)
  })

  it('cancels an already running old schedule before a newer pause can complete', async () => {
    let pending = []
    const scheduling = pauseNextCall(mocks.schedule, ({ notifications }) => { pending = notifications })
    mocks.cancel.mockImplementation(async () => { pending = [] })
    const state = S({ on: true, nudge: false, time: '08:00' })
    const operations = [syncReminder(state)]
    await scheduling.untilInvoked(operations)

    const paused = { ...state, reminderPolicy: { quiet: quiet('07:00', '09:00') } }
    operations.push(syncReminder(paused))
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    scheduling.resume()
    await Promise.all(operations)

    expect(mocks.cancel).toHaveBeenCalledTimes(2)
    const cancelled = mocks.cancel.mock.calls.at(-1)[0].notifications.map(item => item.id)
    expect(cancelled).not.toContain(42) // Rest timer
    expect(cancelled).not.toContain(3000) // Gym geofence
    expect(mocks.schedule).toHaveBeenCalledTimes(1)
    expect(pending).toEqual([])
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.disarm).toHaveBeenCalledTimes(2)
  })

  it('keeps the interactive permission request and skips stale background work', async () => {
    mocks.perm = 'prompt'
    const permission = pauseNextCall(mocks.request, () => {
      mocks.perm = 'granted'
      return { display: 'granted' }
    })
    const state = S({ on: true, nudge: false, time: '08:00' })
    const operations = [syncReminder(state, true)]
    await permission.untilInvoked(operations)

    operations.push(syncReminder({ ...state, reminderPolicy: { quiet: quiet('07:00', '09:00') } }), syncReminder(state))
    permission.resume()
    expect(await Promise.all(operations)).toEqual([true, true, true])

    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(mocks.cancel).toHaveBeenCalledTimes(2)
    expect(mocks.schedule).toHaveBeenCalledTimes(1)
    expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(state, scheduled(), expect.any(Number), localTZ())
  })

  it('reports failure when the OS does not cancel the existing reminders', async () => {
    mocks.cancel.mockRejectedValueOnce(new Error('cancel failed'))
    expect(await syncReminder(S({ on: true, time: '08:00' }))).toBe(false)
    expect(mocks.schedule).not.toHaveBeenCalled()
  })
})
