import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recordBuddySummaryActivity } from './buddy-summary-activity.js'

const mocks = vi.hoisted(() => ({ api: vi.fn(), state: {}, mobile: false }))
vi.mock('./api.js', () => ({ api: mocks.api }))
vi.mock('./mobile.js', () => ({ get MOBILE() { return mocks.mobile } }))
vi.mock('../store/useStore.js', () => ({ useStore: { getState: () => mocks.state } }))

const account = 'account-a'
const current = () => ({
  ready: true, user: { id: account }, tourSandbox: false,
  sync: { held: false }, config: { buddySummaryActivity: true },
})

beforeEach(() => {
  mocks.state = current()
  mocks.mobile = false
  mocks.api.mockReset().mockResolvedValue({ ok: true })
  vi.stubGlobal('navigator', { onLine: true })
})
afterEach(() => vi.unstubAllGlobals())

it.each(['weekly-report', 'monthly-report', 'next-workout-start'])('sends only the %s event', async event => {
  await expect(recordBuddySummaryActivity(event, account)).resolves.toBe(true)
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith('/api/buddy/summary-activity', {
    method: 'POST', body: JSON.stringify({ event }), timeout: 3000, redirect: 'error',
  })
})

it.each([
  { ready: false }, { user: null }, { user: { id: 'account-b' } }, { tourSandbox: true },
  { sync: { held: true } }, { sync: { auth: true } }, { config: null }, { config: { buddySummaryActivity: 'true' } },
])('skips a session that no longer meets the requirements (%j)', async change => {
  mocks.state = { ...mocks.state, ...change }
  await expect(recordBuddySummaryActivity('weekly-report', account)).resolves.toBe(false)
  expect(mocks.api).not.toHaveBeenCalled()
})

it('skips an offline browser and uses the paired transport on native', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  await expect(recordBuddySummaryActivity('next-workout-start', account)).resolves.toBe(false)
  expect(mocks.api).not.toHaveBeenCalled()
  mocks.mobile = true
  await expect(recordBuddySummaryActivity('next-workout-start', account)).resolves.toBe(true)
  expect(mocks.api).toHaveBeenCalledTimes(1)
})

it('ignores unknown events and a missing expected account', async () => {
  await expect(recordBuddySummaryActivity('click', account)).resolves.toBe(false)
  await expect(recordBuddySummaryActivity('weekly-report')).resolves.toBe(false)
  expect(mocks.api).not.toHaveBeenCalled()
})

it('silently drops errors and unexpected responses', async () => {
  mocks.api.mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValueOnce({ ok: false })
  await expect(recordBuddySummaryActivity('monthly-report', account)).resolves.toBe(false)
  await expect(recordBuddySummaryActivity('monthly-report', account)).resolves.toBe(false)
  expect(mocks.api).toHaveBeenCalledTimes(2)
})
