// @vitest-environment happy-dom
import { expectedAppName } from '../test-brand.js'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Login from './Login.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

/* The sign-in screen with password sign-in (#118). Only an instance that advertises
   `password_login` shows any of it; there, a browser without passkey support finally has a way
   in instead of being told to stay local, and creating a profile can use a password. */
const mocks = vi.hoisted(() => {
  const state = { webauthn: true, config: null, base: null, sheets: [] }
  state.loadConfig = vi.fn(async () => state.config)
  state.snapshot = () => ({
    config: state.config, S: {},
    setUser: vi.fn(), adoptProfile: vi.fn(), setGuest: vi.fn(), loadConfig: state.loadConfig,
    pushState: vi.fn(), pullState: vi.fn(),
  })
  return state
})
vi.mock('../store/useStore.js', () => {
  const useStore = selector => selector ? selector(mocks.snapshot()) : mocks.snapshot()
  useStore.getState = mocks.snapshot
  return { useStore, hasData: () => false }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: vi.fn(), openSheet: render => { mocks.sheets.push(render); return {} } })
  const useUI = selector => selector ? selector(snap()) : snap()
  useUI.getState = snap
  return { useUI }
})
vi.mock('../lib/api.js', () => ({
  webauthnOK: () => mocks.webauthn, passkeyLogin: vi.fn(), passkeyRegister: vi.fn(), BIO: 'your fingerprint', bio: () => 'your fingerprint',
  api: vi.fn(), passkeyAssertion: vi.fn(), passwordLogin: vi.fn(), passwordRegister: vi.fn(), passwordResetRedeem: vi.fn(),
}))
vi.mock('../lib/demo.js', () => ({ DEMO: false, REPO: 'https://example.invalid' }))
vi.mock('../lib/budboost.js', () => ({ get BUDBOOST_SERVER() { return mocks.base } }))
vi.mock('../sheets.jsx', () => ({ askAddDeviceData: vi.fn(), confirmSheet: vi.fn() }))

const mounted = []
function mount(el) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  act(() => root.render(el))
  return host
}
const buttons = host => [...host.querySelectorAll('button:not(.lang-chip)')].map(b => b.textContent)
const button = (host, text) => [...host.querySelectorAll('button')].find(b => b.textContent === text)

beforeEach(() => {
  mocks.webauthn = true
  mocks.config = null
  mocks.base = null
  mocks.sheets.length = 0
  mocks.loadConfig.mockReset().mockImplementation(async () => mocks.config)
})
afterEach(() => { act(() => { mounted.splice(0).forEach(({ root, host }) => { root.unmount(); host.remove() }) }) })

describe('Login with password sign-in', () => {
  it.each([null, { allow_guest: true }, { password_login: true, allow_guest: false }])('the fixed BudBoost app only offers account actions (%j)', config => {
    mocks.base = 'https://budboost.com.br'
    mocks.config = config
    mocks.webauthn = false
    const page = mount(<Login />)
    expect(buttons(page)).toEqual(['Sign in', 'Create new profile', 'Lost access?'])
    act(() => button(page, 'Sign in').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    expect(sheet.querySelector('input[autocomplete="current-password"]')).toBeTruthy()
    expect(sheet.querySelector('input[type="url"]')).toBeNull()
  })

  it('an instance without passwords keeps the available sign-in methods', () => {
    mocks.config = { password_login: false }
    const page = mount(<Login />)
    expect(buttons(page)).not.toContain('Sign in with password')
    expect(page.textContent).toContain('Passkeys use your fingerprint. No passwords to remember.')
    mocks.webauthn = false
    const noPasskeys = mount(<Login />)
    if (expectedAppName === 'BudBoost') {
      expect(noPasskeys.textContent).toContain('this instance requires an account')
      expect(noPasskeys.textContent).not.toContain('locally on this device')
    } else {
      expect(noPasskeys.textContent).toContain("This browser doesn't do passkeys, but you can still use openGym locally on this device.")
    }
    expect(buttons(noPasskeys)).not.toContain('Sign in with password')
  })

  it.each([null, {}, { allow_guest: true }, { allow_guest: false }])('requires an account on the BudBoost website regardless of the fetched config (%j)', config => {
    mocks.config = config
    const page = mount(<Login />)
    expect(buttons(page).includes('Continue without account')).toBe(expectedAppName !== 'BudBoost' && config?.allow_guest !== false)
    expect(buttons(page)).toContain('Create new profile')
  })

  it('recovers the website password option after an unavailable configuration without enabling guest access', async () => {
    mocks.webauthn = false
    const page = mount(<Login />)
    if (expectedAppName !== 'BudBoost') {
      expect(buttons(page)).toContain('Continue without account')
      expect(buttons(page)).not.toContain('Try again')
      return
    }
    expect(page.querySelector('[role="status"]').textContent).toBe('Could not connect')
    expect(buttons(page)).toEqual(['Try again'])
    let resolve
    mocks.loadConfig.mockReturnValueOnce(new Promise(done => { resolve = done }))
    act(() => button(page, 'Try again').click())
    expect(button(page, 'Try again').disabled).toBe(true)
    expect(page.querySelector('[role="status"]').textContent).toBe('Loading…')
    await act(async () => {
      mocks.config = { password_login: true, allow_guest: true }
      resolve(mocks.config)
    })
    expect(buttons(page)).toEqual(['Sign in with password', 'Create new profile', 'Lost access?'])
  })

  it('next to passkeys it is a second button, and the footer no longer says "no passwords"', () => {
    mocks.config = { password_login: true, allow_guest: true }
    const page = mount(<Login />)
    expect(buttons(page).slice(0, 3)).toEqual(['Sign in with passkey', 'Sign in with password', 'Create new profile'])
    expect(page.textContent).toContain('Passkeys use your fingerprint. A password works too, where passkeys do not.')
    act(() => button(page, 'Sign in with password').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    expect(sheet.querySelector('h3').textContent).toBe('Sign in with password')
    expect(sheet.querySelector('input[autocomplete="current-password"]')).toBeTruthy()
  })

  it('a browser without passkeys gets a way in instead of "stay local"', () => {
    mocks.webauthn = false
    mocks.config = { password_login: true, allow_guest: false }
    const page = mount(<Login />)
    expect(page.textContent).toContain("This browser doesn't support passkeys. Sign in with your name and password instead.")
    expect(page.textContent).not.toContain('Try a browser or device with passkey support.')
    expect(buttons(page)).toEqual(['Sign in with password', 'Create new profile', 'Lost access?'])
    // Creating a profile here can only mean a password: no passkey/password choice to make.
    act(() => button(page, 'Create new profile').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    expect(sheet.querySelector('.seg')).toBeNull()
    expect(sheet.querySelector('input[placeholder="Repeat the password"]')).toBeTruthy()
    expect(buttons(sheet)).toContain('Create new profile')
  })

  it('where both work, creating a profile starts on the passkey and switches to a password', () => {
    mocks.config = { password_login: true, invite_only: true }
    const page = mount(<Login />)
    act(() => button(page, 'Create new profile').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    expect(buttons(sheet)).toContain('Create passkey')
    act(() => button(sheet, 'Password').click())
    expect(buttons(sheet)).toContain('Create new profile')
    expect(sheet.querySelector('input[placeholder="Invite code"]')).toBeTruthy()
    expect(sheet.querySelector('input[autocomplete="new-password"]')).toBeTruthy()
  })

  it.each([{ invite_only: true }, { invite_only: false }])('shows sign-in and waits for the first registration config lookup (%j)', async config => {
    let resolve
    mocks.base = 'https://budboost.com.br'
    mocks.loadConfig.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const page = mount(<Login />)
    expect(buttons(page)).toContain('Sign in')
    act(() => button(page, 'Create new profile').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    expect(sheet.querySelector('[role="status"]')).not.toBeNull()
    expect(sheet.querySelector('form')).toBeNull()

    await act(async () => {
      mocks.config = config
      resolve(config)
    })
    expect(Boolean(sheet.querySelector('input[placeholder="Invite code"]'))).toBe(!!config?.invite_only)
    expect(buttons(sheet)).toContain('Create new profile')
    expect(sheet.querySelector('[role="status"]')).toBeNull()
  })

  it('can recover the invite requirement without closing registration after a failed lookup', async () => {
    mocks.base = 'https://budboost.com.br'
    const page = mount(<Login />)
    act(() => button(page, 'Create new profile').click())
    const sheet = mount(mocks.sheets[0](() => {}))
    await act(async () => {})
    expect(sheet.querySelector('[role="status"]').textContent).toBe('Could not connect')
    expect(sheet.querySelector('form')).toBeNull()

    let resolve
    mocks.loadConfig.mockReturnValueOnce(new Promise(done => { resolve = done }))
    act(() => button(sheet, 'Try again').click())
    expect(sheet.querySelector('[role="status"]').textContent).toBe('Loading…')
    await act(async () => {
      mocks.config = { invite_only: true }
      resolve(mocks.config)
    })
    expect(sheet.querySelector('input[placeholder="Invite code"]')).toBeTruthy()
    expect(buttons(sheet)).toContain('Create new profile')
  })
})
