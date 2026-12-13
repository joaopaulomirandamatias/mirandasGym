// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BuddyProgressNotificationSettings from './BuddyProgressNotificationSettings.jsx'
import { useStore } from '../store/useStore.js'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  id: vi.fn(),
  supported: vi.fn(),
  prepare: vi.fn(),
  enable: vi.fn(),
}))
vi.mock('../lib/api.js', async importOriginal => ({ ...await importOriginal(), api: mocks.api }))
vi.mock('../lib/push.js', () => ({
  deviceId: mocks.id, enablePush: mocks.enable, preparePush: mocks.prepare, pushSupported: mocks.supported,
}))
vi.mock('../lib/format.js', async importOriginal => ({ ...await importOriginal(), localTZ: () => 'America/Belem' }))

const ENDPOINT = '/api/buddy/progress/notifications'
const off = { cadence: 'off', deviceId: null, timeZone: null }
const browser = 'browser_actual'
const active = { cadence: 'monthly', deviceId: 'browser_other', timeZone: 'America/Belem' }
const setup = { key: 'prepared' }
let root, container
globalThis.IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  vi.resetAllMocks()
  mocks.id.mockReturnValue(browser)
  mocks.supported.mockReturnValue(true)
  mocks.prepare.mockResolvedValue(setup)
  mocks.api.mockResolvedValue(off)
  useStore.setState({ user: { id: 'user-a' } })
  vi.stubGlobal('Notification', { permission: 'default' })
})
afterEach(() => {
  if (root) act(() => root.unmount())
  container?.remove()
  root = container = null
  useStore.setState({ user: null })
  vi.unstubAllGlobals()
})

const show = monthlyAllowed => root.render(<BuddyProgressNotificationSettings userId="user-a" pt monthlyAllowed={monthlyAllowed} />)
async function mount(monthlyAllowed) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => show(monthlyAllowed))
}

function findButton(text) {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
  expect(button).toBeDefined()
  return button
}
const click = text => act(async () => { findButton(text).click() })

function select(cadence) {
  act(() => {
    const select = container.querySelector('select')
    select.value = cadence
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('Buddy progress notification preferences', () => {
  it('loads, then waits for an explicit opt-in and chosen cadence', async () => {
    await mount()
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT]])
    expect(container.textContent).toContain('Desativados')
    expect(mocks.enable).not.toHaveBeenCalled()
    select('both')
    const preference = { cadence: 'both', deviceId: browser, timeZone: 'America/Belem' }
    mocks.api.mockResolvedValueOnce(preference)
    await click('Receber neste navegador')
    expect(mocks.enable).toHaveBeenCalledWith(setup, expect.any(Function))
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT], [ENDPOINT, { method: 'PUT', body: JSON.stringify(preference) }]])
    expect(mocks.enable.mock.invocationCallOrder[0]).toBeLessThan(mocks.api.mock.invocationCallOrder[1])
    expect(container.textContent).toContain('Semanais e mensais · Neste navegador')
  })

  it('confirms a browser that already has permission in the save gesture', async () => {
    Notification.permission = 'granted'
    mocks.api.mockResolvedValueOnce({ ...active, deviceId: browser }).mockResolvedValueOnce({ ...active, cadence: 'weekly', deviceId: browser })
    await mount()
    select('weekly')
    await act(async () => {
      findButton('Salvar frequência').click()
      expect(mocks.enable).toHaveBeenCalledWith(setup, expect.any(Function))
    })
    expect(container.textContent).toContain('Semanais · Neste navegador')
  })

  it('pauses a saved monthly choice on Free and replaces it only on an explicit weekly save', async () => {
    const monthly = { ...active, deviceId: browser }
    mocks.api.mockResolvedValueOnce(monthly)
    await mount()
    expect(container.querySelector('select').value).toBe('monthly')

    await act(async () => show(false))
    expect(container.querySelector('[role="status"]').textContent).toContain('Mensal pausado no plano Grátis')
    expect([...container.querySelectorAll('option')].map(option => option.value)).toEqual(['weekly'])
    expect(findButton('Desativar')).toBeDefined()
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT]])
    expect(mocks.enable).not.toHaveBeenCalled()

    await act(async () => show(true))
    expect(container.querySelector('select').value).toBe('monthly')
    expect(container.querySelector('[role="status"]').textContent).toContain('Mensais · Neste navegador')
    expect([...container.querySelectorAll('option')].map(option => option.value)).toEqual(['weekly', 'monthly', 'both'])

    await act(async () => show(false))
    const weekly = { ...monthly, cadence: 'weekly' }
    mocks.api.mockResolvedValueOnce(weekly)
    await click('Salvar frequência')
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT], [ENDPOINT, { method: 'PUT', body: JSON.stringify(weekly) }]])
    await act(async () => show(true))
    expect(container.querySelector('select').value).toBe('weekly')
    expect(container.querySelector('[role="status"]').textContent).toContain('Semanais · Neste navegador')
  })

  it('allows turning off the reminder from a different browser without push support', async () => {
    mocks.supported.mockReturnValue(false)
    mocks.api.mockResolvedValueOnce(active)
    await mount()
    expect(container.textContent).toContain('Mensais · Em outro navegador')
    await click('Desativar')
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT], [ENDPOINT, { method: 'PUT', body: '{"cadence":"off"}' }]])
    expect(mocks.enable).not.toHaveBeenCalled()
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Desativados')
  })

  it('keeps the preference off when browser verification fails', async () => {
    mocks.enable.mockRejectedValue(new Error('Denied'))
    await mount()
    await click('Receber neste navegador')
    expect(container.querySelector('[role="alert"]').textContent).toContain('Permita as notificações')
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT]])
  })

  it('offers another read when loading fails, before making any write available', async () => {
    mocks.api.mockRejectedValueOnce(new Error('Offline'))
    await mount()
    expect(container.querySelector('[role="alert"]').textContent).toContain('carregar')
    expect(container.querySelector('select')).toBeNull()
    await click('Tentar novamente')
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT], [ENDPOINT]])
    expect(container.textContent).toContain('Desativados')
  })

  it('keeps the opt-in disabled until browser setup succeeds, without prompting on retry', async () => {
    mocks.prepare.mockRejectedValueOnce(new Error('Offline'))
    await mount()
    const optIn = findButton('Receber neste navegador')
    expect(optIn.disabled).toBe(true)
    expect(container.querySelector('[role="alert"]').textContent).toContain('preparar as notificações')
    await click('Tentar novamente')
    expect(optIn.disabled).toBe(false)
    expect(mocks.enable).not.toHaveBeenCalled()
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT]])
  })

  it('discards a pending opt-in after switching accounts and even after switching back', async () => {
    let finish
    mocks.enable.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await mount()
    await click('Receber neste navegador')
    expect(findButton('Receber neste navegador').disabled).toBe(true)
    const isCurrent = mocks.enable.mock.lastCall[1]
    expect(isCurrent()).toBe(true)
    act(() => {
      useStore.setState({ user: { id: 'user-b' } })
      useStore.setState({ user: { id: 'user-a' } })
    })
    expect(isCurrent()).toBe(false)
    await act(async () => finish())
    expect(mocks.api.mock.calls).toEqual([[ENDPOINT]])
  })

  it('preserves the saved status when the server refuses the browser at save time', async () => {
    mocks.api.mockResolvedValueOnce(active).mockRejectedValueOnce({ data: { code: 'buddy-progress-subscription-required' } })
    await mount()
    await click('Receber neste navegador')
    expect(container.querySelector('[role="alert"]').textContent).toContain('Permita as notificações')
    expect(container.textContent).toContain('Mensais · Em outro navegador')
  })
})
