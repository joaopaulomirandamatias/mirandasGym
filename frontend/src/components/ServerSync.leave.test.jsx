// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

/* When Disconnect, Sign out or Sign out everywhere fails, the toast says what that action was and
   what still stands: "Sign out everywhere" was the only wording, whichever one had failed. */
const mocks = vi.hoisted(() => ({ toast: null, disconnectServer: null, signOut: null, signOutAll: null, server: null, login: vi.fn() }))
vi.mock('../store/useStore.js', () => {
  const snap = () => ({
    sync: mocks.server ? { status: 'auth', auth: true, server: mocks.server } : null,
    user: mocks.server ? { id: '1', name: 'Ana' } : null, config: null, syncNow: async () => null,
    disconnectServer: (...a) => mocks.disconnectServer(...a),
    signOut: (...a) => mocks.signOut(...a),
    signOutAll: (...a) => mocks.signOutAll(...a)
  })
  const useStore = selector => (selector ? selector(snap()) : snap())
  useStore.getState = snap
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: m => mocks.toast(m), openSheet: vi.fn() })
  const useUI = selector => (selector ? selector(snap()) : snap())
  useUI.getState = snap
  return { useUI }
})
vi.mock('../lib/media-sync.js', () => ({ syncMedia: vi.fn() }))
vi.mock('../lib/mobile.js', () => ({ get MOBILE() { return !!mocks.server } }))
vi.mock('../lib/budboost.js', () => ({ get BUDBOOST_SERVER() { return mocks.server } }))
vi.mock('./PasswordAuth.jsx', () => ({ passwordOn: () => false, openPasswordSignIn: mocks.login }))
vi.mock('../lib/api.js', () => ({ passkeyLogin: vi.fn(), webauthnOK: () => true }))
vi.mock('../sheets.jsx', () => ({ askAddDeviceData: vi.fn() }))
vi.mock('../views/MobileOnboarding.jsx', () => ({ ConnectSheet: () => null }))

const { leaveServer, OwedSheet, ServerSyncSection, connectionView, connectServer } = await import('./ServerSync.jsx')

const fail = () => vi.fn(async () => { throw new Error('boom') })
beforeEach(() => {
  mocks.server = null
  mocks.login.mockClear()
  mocks.toast = vi.fn()
  mocks.disconnectServer = fail()
  mocks.signOut = fail()
  mocks.signOutAll = fail()
})

describe('BudBoost mobile with a fixed server and no cached config', () => {
  beforeEach(() => { mocks.server = 'https://budboost.com.br' })

  it('uses account sign-in for local and expired sessions, including legacy connect actions', () => {
    expect(connectionView({ status: 'local' }).action).toBe('signin')
    expect(connectionView({ status: 'auth' }).action).toBe('signin')
    connectServer()
    expect(mocks.login).toHaveBeenCalledTimes(1)
  })

  it('offers the same sign-in in settings and before leaving with unsynced changes', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const close = vi.fn()
    try {
      act(() => root.render(<ServerSyncSection />))
      expect(host.textContent).toContain('budboost.com.br')
      expect(host.textContent).not.toMatch(/Cloudflare Access|Pair again/)
      act(() => [...host.querySelectorAll('.lrow-t')].find(el => el.textContent === 'Sign in').click())
      expect(mocks.login).toHaveBeenCalledTimes(1)
      act(() => root.render(<OwedSheet kind="signout" count={2} exportBackup={vi.fn()} close={close} />))
      expect(host.textContent).toContain('Sign in again, or export a backup first.')
      expect(host.textContent).toContain('Export backup (JSON)')
      expect(host.textContent).not.toContain('Pair again')
      act(() => [...host.querySelectorAll('button')].find(b => b.textContent === 'Sign in').click())
      expect(close).toHaveBeenCalledTimes(1)
      expect(mocks.login).toHaveBeenCalledTimes(2)
    } finally {
      act(() => root.unmount())
    }
  })
})

describe('leaving the server, when it fails', () => {
  it.each([
    ['disconnect', 'disconnectServer', 'Couldn’t disconnect. You’re still connected.'],
    ['signout', 'signOut', 'Couldn’t sign out. You’re still signed in.'],
    ['everywhere', 'signOutAll', 'Couldn’t sign out everywhere. You’re still signed in.']
  ])('%s says its own words and leaves the screen where it is', async (kind, method, line) => {
    const done = vi.fn()
    await leaveServer(kind, { exportBackup: vi.fn(), exportBackupZip: vi.fn(), done })
    expect(mocks[method]).toHaveBeenCalledTimes(1)
    expect(mocks.toast).toHaveBeenCalledTimes(1)
    expect(mocks.toast).toHaveBeenCalledWith(line)
    expect(done).not.toHaveBeenCalled()
  })
})

describe('the sheet that offers going ahead anyway, when that fails', () => {
  it.each([
    ['disconnect', 'disconnectServer', 'Disconnect anyway', 'Couldn’t disconnect. You’re still connected.'],
    ['signout', 'signOut', 'Sign out anyway', 'Couldn’t sign out. You’re still signed in.']
  ])('%s says its own words', async (kind, method, label, line) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() => root.render(<OwedSheet kind={kind} count={2} exportBackup={vi.fn()} exportBackupZip={vi.fn()} done={vi.fn()} close={vi.fn()} />))
    const btn = [...host.querySelectorAll('button')].find(b => b.textContent.includes(label))
    await act(async () => { btn.click() })
    expect(mocks[method]).toHaveBeenCalledWith({ force: true })
    expect(mocks.toast).toHaveBeenCalledWith(line)
    act(() => root.unmount()); host.remove()
  })
})
