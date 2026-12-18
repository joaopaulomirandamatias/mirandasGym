// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Settings from './Settings.jsx'
import { searchSettings } from './settings-pages.js'
import { BUDBOOST_ANDROID_APK } from '../lib/budboost-download.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const branded = import.meta.env.VITE_BUDBOOST_BRAND === '1'

// Only the self-hosted Android APK may check for and install updates. Exercise the actual
// build flag so the update gate and the translated product name always refer to the same app.
const mocks = vi.hoisted(() => {
  const state = { S: null, MOBILE: false, android: false, channel: 'sideload' }
  state.snapshot = () => ({
    S: state.S,
    user: null,
    update: mut => {
      const next = structuredClone(state.S)
      mut(next)
      state.S = next
    },
    replaceState: vi.fn(), setUser: vi.fn(), pullState: vi.fn(), pushState: vi.fn(),
    signOut: vi.fn(), signOutAll: vi.fn(), resetDemo: vi.fn(), disconnectServer: vi.fn(),
  })
  state.checkForUpdate = vi.fn(() => Promise.resolve({ hasUpdate: true, latestVersion: '9.9.9', apkUrl: 'https://x/opengym.apk', hashUrl: null }))
  state.confirmSheet = vi.fn()
  state.forget = vi.fn()
  return state
})
vi.mock('../store/useStore.js', () => {
  const useStore = selector => selector ? selector(mocks.snapshot()) : mocks.snapshot()
  useStore.getState = mocks.snapshot
  return { useStore, DEF: { reminder: { time: '17:30' } }, hasData: () => false }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: vi.fn(), openSheet: vi.fn() })
  const useUI = selector => selector ? selector(snap()) : snap()
  useUI.getState = snap
  return { useUI }
})
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }))
vi.mock('../lib/api.js', () => ({
  api: vi.fn(), webauthnOK: () => false, passkeyLogin: vi.fn(), passkeyRegister: vi.fn(), IS_ANDROID: false,
}))
vi.mock('../lib/push.js', () => ({ pushSupported: () => false, enablePush: vi.fn(), disablePush: vi.fn(), sendTestPush: vi.fn() }))
vi.mock('../lib/wakelock.js', () => ({ wakeLockSupported: () => false }))
// MOBILE is read at render time through a getter so one module mock serves both builds.
vi.mock('../lib/mobile.js', () => ({
  get MOBILE() { return mocks.MOBILE },
  isAndroid: () => Promise.resolve(mocks.android),
  shareExport: vi.fn(), syncReminder: vi.fn(),
}))
vi.mock('../lib/update.js', () => ({
  checkForUpdate: (...a) => mocks.checkForUpdate(...a),
  downloadAndInstall: vi.fn(),
  forgetDownloadedUpdate: (...a) => mocks.forget(...a),
}))
vi.mock('../lib/channel.js', () => ({ getChannel: () => Promise.resolve(mocks.channel), gymReminderBuilt: () => Promise.resolve(true) }))
vi.mock('./MobileOnboarding.jsx', () => ({ ConnectSheet: () => null }))
vi.mock('../sheets.jsx', () => ({
  starterPlanSheet: vi.fn(), confirmSheet: (...a) => mocks.confirmSheet(...a), importFromApp: vi.fn(),
  importFromHevy: vi.fn(), equipmentProfileSheet: vi.fn(), menuSheet: vi.fn(),
}))

globalThis.__APP_VERSION__ ??= 'test'

let host, root
beforeEach(() => {
  mocks.S = {
    unit: 'kg', restSec: 90, restPauseSec: 15, sound: false, effort: 'none',
    gifSize: 'full', workouts: [], routines: [], exWeights: {},
  }
  mocks.MOBILE = false
  mocks.android = false
  mocks.channel = 'sideload'
  mocks.checkForUpdate.mockReset()
  mocks.confirmSheet.mockClear()
  mocks.forget.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

// The effect resolves two promises (isAndroid, then checkForUpdate) before the row can render.
const mount = async () => {
  await act(async () => { root.render(<Settings page="about" />) })
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve() })
}
const updateRow = () => [...host.querySelectorAll('.lrow')].find(r => /Update to (openGym|BudBoost) v/.test(r.textContent))
const checkRow = () => [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes('Check for updates'))
const webRow = () => [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes('Get the Android app'))

function expectNoUpdater() {
  expect(mocks.checkForUpdate).not.toHaveBeenCalled()
  expect(mocks.confirmSheet).not.toHaveBeenCalled()
  expect(mocks.forget).not.toHaveBeenCalled()
  expect(updateRow()).toBeUndefined()
  expect(checkRow()).toBeUndefined()
}

describe('Settings — in-app update check', () => {
  it('web build: never asks for releases; the Updates section points at the APK instead', async () => {
    await mount()
    expectNoUpdater()
    expect(webRow()).toBeTruthy()
  })

  it('mobile build on iOS: no check, no row, no section', async () => {
    mocks.MOBILE = true
    await mount()
    expectNoUpdater()
    expect(webRow()).toBeUndefined()
  })

  it('Google Play build: Play installs the updates, so no check and no row', async () => {
    mocks.MOBILE = true
    mocks.android = true
    mocks.channel = 'play'
    await mount()
    expectNoUpdater()
  })

  it('only the self-hosted APK checks for a release and asks before downloading', async () => {
    mocks.MOBILE = true
    mocks.android = true
    await mount()
    if (branded) expectNoUpdater()
    else {
      expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1)
      expect(updateRow()?.textContent).toContain('Update to openGym v9.9.9')
      act(() => { updateRow().click() })
      expect(mocks.confirmSheet).toHaveBeenCalledTimes(1)
      expect(mocks.confirmSheet.mock.calls[0][0].title).toBe('Update to 9.9.9?')
    }
  })

  it('only the self-hosted APK offers a manual check when no newer release is available', async () => {
    mocks.MOBILE = true
    mocks.android = true
    mocks.checkForUpdate.mockResolvedValueOnce({ hasUpdate: false, latestVersion: 'test', apkUrl: null, hashUrl: null })
    await mount()
    if (branded) expectNoUpdater()
    else {
      expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1)
      expect(updateRow()).toBeUndefined()
      expect(checkRow()).toBeTruthy()
      await act(async () => { checkRow().click(); await Promise.resolve() })
      expect(mocks.checkForUpdate).toHaveBeenCalledTimes(2)
      await act(async () => { await Promise.resolve() })
      expect(updateRow()?.textContent).toContain('Update to openGym v9.9.9')
    }
  })

  it('only the self-hosted APK offers a retry if the release server is unreachable', async () => {
    mocks.MOBILE = true
    mocks.android = true
    mocks.checkForUpdate.mockRejectedValueOnce(new Error('offline'))
    await mount()
    if (branded) expectNoUpdater()
    else {
      expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1)
      expect(updateRow()).toBeUndefined()
      expect(checkRow()).toBeTruthy()
    }
  })

  it('only the self-hosted APK clears the download cache once no newer release is available', async () => {
    mocks.MOBILE = true
    mocks.android = true
    await mount()
    expect(mocks.forget).not.toHaveBeenCalled()   // 9.9.9 is waiting: its APK may be the one in the cache
    act(() => root.unmount())
    root = createRoot(host)
    mocks.checkForUpdate.mockResolvedValueOnce({ hasUpdate: false, latestVersion: 'test', apkUrl: null, hashUrl: null })
    await mount()
    if (branded) expectNoUpdater()
    else expect(mocks.forget).toHaveBeenCalledTimes(1)
  })
})

const versionRow = () => [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes('Version'))
describe('Settings → About: which APK this is', () => {
  it('only the self-hosted APK names its kind and the animation size built in', async () => {
    mocks.MOBILE = true
    mocks.android = true
    await mount()
    if (branded) expect(versionRow().textContent).not.toMatch(/APK,|animations at/)
    else expect(versionRow().textContent).toContain('Standard APK, animations at 180 px')
  })

  it('not on the web, iOS or the Google Play build', async () => {
    await mount()
    expect(versionRow().textContent).not.toContain('APK,')
    for (const [android, channel] of [[false, 'sideload'], [true, 'play']]) {
      act(() => root.unmount())
      root = createRoot(host)
      mocks.MOBILE = true
      mocks.android = android
      mocks.channel = channel
      await mount()
      expect(versionRow().textContent).not.toContain('APK,')
    }
  })
})

// Google Play's payments policy: no links to pay outside Play billing for anything but a
// registered charity, so the Play build has no coffee links, only its own rating row.
describe('Settings: support links', () => {
  const row = text => [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes(text))
  function expectSupport(play) {
    for (const name of ['Buy me a coffee', 'Ko-fi', 'GitHub Sponsors']) {
      expect(!!row(name), name).toBe(!branded && !play)
    }
    expect(!!row('Rate openGym on Google Play')).toBe(!branded && play)
    expect(row('Rate BudBoost on Google Play')).toBeUndefined()
  }
  it('only the self-hosted APK offers donation links and neither APK offers a Play rating', async () => {
    mocks.MOBILE = true
    mocks.android = true
    await mount()
    expectSupport(false)
  })
  it('Google Play has no donations and only openGym offers its rating link', async () => {
    mocks.MOBILE = true
    mocks.android = true
    mocks.channel = 'play'
    await mount()
    expectSupport(true)
    expect(host.textContent).not.toContain('A coffee keeps it that way')
  })
  it('only the self-hosted website offers donation links', async () => {
    await mount()
    expectSupport(false)
  })
})

// #1482: Report a problem opens GitHub's bug form with the version and device filled in, and that is all.
describe('Settings — Report a problem', () => {
  const row = () => [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes('Report a problem'))
  it('BudBoost opens its privacy policy and openGym offers its own prefilled bug form', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      mocks.MOBILE = true
      mocks.android = true
      mocks.channel = 'play'
      await mount()
      const privacy = [...host.querySelectorAll('.lrow')].find(r => r.textContent.includes('Política de privacidade'))
      if (branded) {
        expect(row()).toBeUndefined()
        act(() => privacy.click())
        expect(open).toHaveBeenCalledExactlyOnceWith('https://budboost.com.br/privacidade.html', '_blank', 'noopener')
      } else {
        expect(privacy).toBeUndefined()
        act(() => { row().click() })
        const u = new URL(open.mock.calls.at(-1)[0])
        expect(u.pathname).toMatch(/\/issues\/new$/)
        expect(u.searchParams.get('template')).toBe('bug_report.yml')
        expect(u.searchParams.get('version')).toBe(__APP_VERSION__ + ' (Google Play)')
        expect(u.searchParams.get('environment')).toMatch(/^openGym app/)
        expect([...u.searchParams.keys()].sort()).toEqual(['environment', 'template', 'version'])
      }
    } finally { open.mockRestore() }
  })
})

describe('About links by build', () => {
  it.each(['sideload', 'play', 'fdroid', 'ios'])('keeps the links and update search results consistent on %s', async channel => {
    mocks.MOBILE = true
    mocks.android = channel !== 'ios'
    mocks.channel = channel
    await mount()
    if (branded) {
      expectNoUpdater()
      expect(host.textContent).not.toMatch(/Report a problem|Rate (openGym|BudBoost)|Buy me a coffee|Ko-fi|GitHub Sponsors|F-Droid installs the updates/)
    } else {
      expect(host.textContent).toContain('Report a problem')
      if (channel === 'ios') expect(host.textContent).toContain('Rate openGym on the App Store')
      if (channel === 'fdroid') expect(host.textContent).toContain('F-Droid installs the updates')
    }
    const ctx = { mobile: true, android: mocks.android, selfUpdate: channel === 'sideload' }
    const finds = title => searchSettings(title, ctx).some(result => result.title === title)
    expect(finds('Check for updates')).toBe(!branded && channel === 'sideload')
    expect(finds('Report a problem')).toBe(!branded)
  })

  it('offers the correct public APK and source code for each brand', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      await mount()
      act(() => webRow().click())
      expect(open).toHaveBeenCalledExactlyOnceWith(branded ? BUDBOOST_ANDROID_APK : 'https://opengym.ch/#download', '_blank', 'noopener')
      const source = [...host.querySelectorAll('a')].find(link => link.textContent === 'Source code')
      expect(source.href).toBe(branded
        ? 'https://github.com/joaopaulomirandamatias/mirandasGym/tree/codex/budboost-roadmap'
        : 'https://github.com/DuarteSantos8/openGym')
      expect(host.textContent).toContain('AGPL v3')
      expect(mocks.checkForUpdate).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
  })
})

