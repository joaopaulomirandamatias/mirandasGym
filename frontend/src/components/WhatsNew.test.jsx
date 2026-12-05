// @vitest-environment happy-dom
// Home's one look per start (components/WhatsNew.jsx): only the APK that installs its own updates
// hears that a newer version is out; Play, F-Droid, the App Store and the web leave it to them.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const state = { channel: 'sideload', brand: false, toast: null, openSheet: null }
  state.getChannel = vi.fn(async () => state.channel)
  state.checkForUpdate = vi.fn(async () => ({ hasUpdate: true, latestVersion: '9.9.9' }))
  return state
})
vi.mock('../lib/mobile.js', () => ({ MOBILE: true }))
vi.mock('../lib/demo.js', () => ({ DEMO: false }))
vi.mock('../lib/brand.js', async original => ({ ...await original(), get BUD_BRANDING() { return mocks.brand } }))
vi.mock('../lib/channel.js', () => ({ getChannel: mocks.getChannel }))
vi.mock('../lib/update.js', async orig => ({ ...(await orig()), checkForUpdate: mocks.checkForUpdate }))
vi.mock('../store/useUI.js', () => ({ useUI: { getState: () => ({ toast: mocks.toast, openSheet: mocks.openSheet }) } }))
globalThis.__APP_VERSION__ = '1.4.6'

const { lookOnStart, _resetLookForTests } = await import('./WhatsNew.jsx')
const seen = { workouts: [] }

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('gym_seen_version', '1.4.6')
  _resetLookForTests()
  mocks.toast = vi.fn()
  mocks.openSheet = vi.fn()
  mocks.brand = false
  mocks.channel = 'sideload'
  mocks.getChannel.mockClear()
  mocks.checkForUpdate.mockClear()
})

describe('the look on start', () => {
  it('the sideloaded APK hears about a newer version, and Update goes to About', async () => {
    const go = vi.fn()
    await lookOnStart(seen, go)
    expect(mocks.toast).toHaveBeenCalledTimes(1)
    const [msg, opts] = mocks.toast.mock.calls[0]
    expect(msg).toContain('9.9.9')
    opts.onAction()
    expect(go).toHaveBeenCalled()
  })

  it.each(['play', 'fdroid', 'offline', 'appstore', 'web'])('%s: nothing, its store updates it', async ch => {
    mocks.channel = ch
    await lookOnStart(seen, () => {})
    expect(mocks.toast).not.toHaveBeenCalled()
    mocks.channel = 'sideload'
  })

  it('a BudBoost APK never checks or announces the upstream release', async () => {
    mocks.brand = true
    await lookOnStart(seen, () => {})
    expect(mocks.getChannel).not.toHaveBeenCalled()
    expect(mocks.checkForUpdate).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('after an update the sheet comes first, and no nudge on top of it', async () => {
    localStorage.setItem('gym_seen_version', '1.4.5')
    await lookOnStart(seen, () => {})
    expect(mocks.openSheet).toHaveBeenCalledTimes(1)
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('during a workout: nothing at all', async () => {
    localStorage.setItem('gym_seen_version', '1.4.5')
    await lookOnStart({ workouts: [], active: { id: 'a' } }, () => {})
    expect(mocks.openSheet).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
  })
})
