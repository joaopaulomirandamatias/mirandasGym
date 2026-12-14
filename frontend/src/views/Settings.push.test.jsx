// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Settings from './Settings.jsx'
import { currentPushTestDevice, enablePush, preparePush, sendTestPush, syncPushSubscription } from '../lib/push.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => {
  const state = { S: null, toast: null, listeners: new Set() }
  state.snapshot = () => ({
    S: state.S,
    user: { id: 'u1', name: 'Test' },          // the Notifications card is signed-in (or mobile) only
    update: mut => {
      const next = structuredClone(state.S)
      mut(next)
      state.S = next
      for (const listener of state.listeners) listener(state.snapshot())
    },
    replaceState: vi.fn(), setUser: vi.fn(), pullState: vi.fn(), pushState: vi.fn(),
    signOut: vi.fn(), signOutAll: vi.fn(), resetDemo: vi.fn(), disconnectServer: vi.fn(),
  })
  return state
})
vi.mock('../store/useStore.js', () => {
  const useStore = selector => selector ? selector(mocks.snapshot()) : mocks.snapshot()
  useStore.getState = mocks.snapshot
  useStore.subscribe = listener => {
    mocks.listeners.add(listener)
    return () => mocks.listeners.delete(listener)
  }
  return { useStore, DEF: { reminder: { time: '17:30' } }, hasData: () => false }
})
vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: mocks.toast, openSheet: vi.fn() })
  const useUI = selector => selector ? selector(snap()) : snap()
  useUI.getState = snap
  return { useUI }
})
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }))
vi.mock('../lib/api.js', () => ({
  api: vi.fn(() => new Promise(() => {})), webauthnOK: () => false, passkeyLogin: vi.fn(), passkeyRegister: vi.fn(), IS_ANDROID: false,
}))
// The switch is what this file is about, so push.js is a supported browser whose sync with the
// server each test decides.
vi.mock('../lib/push.js', () => ({
  deviceId: () => 'settings-browser',
  currentPushTestDevice: vi.fn(async () => ({ deviceId: 'settings-browser', endpoint: 'https://push.example/e1' })),
  pushSupported: () => true,
  preparePush: vi.fn(async () => ({ key: 'prepared' })),
  enablePush: vi.fn(async () => {}),
  disablePush: vi.fn(async () => {}),
  sendTestPush: vi.fn(),
  syncPushSubscription: vi.fn(async () => true),
}))
vi.mock('../lib/wakelock.js', () => ({ wakeLockSupported: () => false }))
vi.mock('../lib/mobile.js', () => ({ MOBILE: false, isAndroid: () => Promise.resolve(false), shareExport: vi.fn(), syncReminder: vi.fn() }))
vi.mock('./MobileOnboarding.jsx', () => ({ ConnectSheet: () => null }))
vi.mock('../sheets.jsx', () => ({
  starterPlanSheet: vi.fn(), confirmSheet: vi.fn(), importFromApp: vi.fn(),
  importFromHevy: vi.fn(), equipmentProfileSheet: vi.fn(),
}))

globalThis.__APP_VERSION__ ??= 'test'

let host, root
beforeEach(() => {
  mocks.S = {
    unit: 'kg', restSec: 90, restPauseSec: 15, sound: true, effort: 'none',
    gifSize: 'full', workouts: [], routines: [], exWeights: {},
  }
  mocks.toast = vi.fn()
  vi.mocked(currentPushTestDevice).mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const mount = async () => { await act(async () => { root.render(<Settings page="reminders" />) }) }
const rowTitled = title => [...host.querySelectorAll('.lrow')].find(r => r.querySelector('.lrow-t')?.textContent === title)
const switchIn = row => row.querySelector('[role="switch"]') || row.querySelector('input[type="checkbox"]') || row.querySelector('button')
const buttonTitled = title => [...host.querySelectorAll('button')].find(button => button.textContent === title)

// What the switch reads when Settings opens. "On" is the server holding this browser's
// subscription; when the server cannot be asked, the browser's own side stands in. A server that
// refused the subscription, a fresh one included (lib/push.js register), has answered, and the
// browser's side must not turn that into "on".
describe('Settings — what the Notifications switch shows when it opens', () => {
  const switchState = () => switchIn(rowTitled('Push notifications')).getAttribute('aria-checked')
  const originalWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const browserHolds = subscription => Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true, value: { ready: Promise.resolve({ pushManager: { getSubscription: async () => subscription } }) },
  })
  afterEach(() => {
    if (originalWorker) Object.defineProperty(navigator, 'serviceWorker', originalWorker); else delete navigator.serviceWorker
    vi.mocked(syncPushSubscription).mockReset().mockImplementation(async () => true)
    vi.mocked(preparePush).mockReset().mockResolvedValue({ key: 'prepared' })
    vi.mocked(enablePush).mockClear()
  })

  it('on, when the server holds this browser\'s subscription', async () => {
    await mount()
    expect(switchState()).toBe('true')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('the browser\'s side, when the server cannot be asked', async () => {
    browserHolds({ endpoint: 'https://push.example/e1' })
    vi.mocked(syncPushSubscription).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await mount()
    expect(switchState()).toBe('true')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('off, with the server\'s reason, when the server refused this browser\'s subscription', async () => {
    // By this point the real register() has dropped both subscriptions, so the browser holds
    // none. One is left here anyway, so the switch reads off because the server refused, and not
    // only because the fallback found nothing.
    browserHolds({ endpoint: 'https://push.example/e1' })
    vi.mocked(syncPushSubscription).mockRejectedValueOnce(
      Object.assign(new Error('this subscription belongs to another account'), { status: 409, refused: true }))
    await mount()
    expect(switchState()).toBe('false')
    expect(mocks.toast).toHaveBeenCalledWith('this subscription belongs to another account')
  })

  it('verifica a inscrição antes de escolher o navegador atual', async () => {
    await mount()
    const select = [...host.querySelectorAll('button')].find(el => el.textContent === 'Receber só neste navegador')
    expect(select).toBeTruthy()
    vi.mocked(syncPushSubscription).mockImplementationOnce(async isCurrent => {
      expect(isCurrent()).toBe(true)
      return false
    })
    await act(async () => { select.click() })
    expect(mocks.S.reminderPolicy).toBeUndefined()
    expect(host.querySelector('[role="alert"]').textContent).toContain('Ative as notificações deste navegador')
    await act(async () => { select.click() })
    expect(mocks.S.reminderPolicy.preferredBrowserId).toBe('settings-browser')
    expect(currentPushTestDevice).toHaveBeenCalledTimes(3)
  })

  it('mostra como reativar ou limpar a preferência se a inscrição selecionada sumir', async () => {
    mocks.S.reminderPolicy = { preferredBrowserId: 'settings-browser', pauseUntil: null }
    vi.mocked(syncPushSubscription).mockResolvedValueOnce(false)
    await mount()
    const destination = rowTitled('Navegador preferido')
    expect(destination.textContent).toContain('Ative as notificações deste navegador')
    const clear = [...host.querySelectorAll('button')].find(el => el.textContent === 'Receber em todos os dispositivos')
    await act(async () => { clear.click() })
    expect(mocks.S.reminderPolicy).toEqual({ preferredBrowserId: null, pauseUntil: null })
  })

  it('retoma a preparação após uma falha sem pedir permissão até o próximo toque na opção', async () => {
    vi.mocked(syncPushSubscription).mockResolvedValueOnce(false)
    vi.mocked(preparePush).mockRejectedValueOnce(new Error('Offline'))
    await mount()
    const toggle = switchIn(rowTitled('Push notifications'))
    expect(toggle.disabled).toBe(true)
    const retry = buttonTitled('Retry')
    expect(retry).toBeDefined()
    await act(async () => { retry.click() })
    expect(toggle.disabled).toBe(false)
    expect(enablePush).not.toHaveBeenCalled()
    await act(async () => {
      toggle.click()
      expect(enablePush).toHaveBeenCalledOnce()
    })
    expect(switchState()).toBe('true')
  })
})

describe('Settings — push test for this browser', () => {
  afterEach(() => vi.mocked(sendTestPush).mockReset())

  it('blocks duplicate clicks and says what was confirmed in Portuguese', async () => {
    let accept
    vi.mocked(sendTestPush).mockImplementationOnce(() => new Promise(resolve => { accept = resolve }))
    await mount()
    const test = buttonTitled('Testar neste navegador')
    await act(async () => { test.click(); test.click() })
    expect(sendTestPush).toHaveBeenCalledTimes(1)
    expect(test.disabled).toBe(true)
    expect(mocks.toast).not.toHaveBeenCalled()
    await act(async () => { accept({ ok: true }) })
    expect(test.disabled).toBe(false)
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('O serviço de notificações aceitou o teste. Confira neste navegador.')
  })

  it('prompts the user to re-enable notifications when this browser has no subscription', async () => {
    vi.mocked(sendTestPush).mockRejectedValueOnce({ status: 409, data: { code: 'push-test-subscription' } })
    await mount()
    await act(async () => { buttonTitled('Testar neste navegador').click() })
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Ative as notificações deste navegador antes de testar.')
    expect(switchIn(rowTitled('Push notifications')).getAttribute('aria-checked')).toBe('false')
    expect(buttonTitled('Testar neste navegador')).toBeUndefined()
  })

  it('shows provider failure and allows a new test when the subscription still exists', async () => {
    vi.mocked(sendTestPush).mockRejectedValueOnce({ status: 502, data: { code: 'push-test-unaccepted' } })
    await mount()
    const test = buttonTitled('Testar neste navegador')
    await act(async () => { test.click() })
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('O serviço de notificações recusou o teste.')
    expect(test.disabled).toBe(false)
  })
})
