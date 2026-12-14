// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BUD_BRANDING } from '../lib/brand.js'
import { setLang } from '../lib/i18n.js'
import { NOTIFY_ID } from '../lib/wrapped.js'
import { wrappedNotificationOwner } from '../lib/wrapped-notify.js'
import { useWrappedUI } from '../lib/wrapped-ui.js'
import { useStore } from '../store/useStore.js'

const native = vi.hoisted(() => {
  vi.stubEnv('VITE_MOBILE', '1')
  const bridge = {
    schedule: vi.fn(), cancel: vi.fn(), getPending: vi.fn(), checkPermissions: vi.fn(),
    addListener: vi.fn(), requestPermissions: vi.fn(), checkExactNotificationSetting: vi.fn(),
  }
  const methods = Object.keys(bridge).filter(name => name !== 'addListener').map(name => ({ name, rtype: 'promise' }))
  methods.push({ name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' })
  vi.stubGlobal('Capacitor', {
    PluginHeaders: [{ name: 'LocalNotifications', methods }],
    nativePromise: async (_plugin, method, args) => method === 'removeListener' ? undefined : bridge[method](args),
    nativeCallback: async (_plugin, _method, args, callback) => { await bridge.addListener(args.eventName, callback); return 'listener' },
  })
  return bridge
})
vi.mock('./Wrapped.jsx', () => ({ default: () => <div data-wrapped-story /> }))
vi.mock('../store/useStore.js', async () => {
  const { create } = await import('zustand')
  const useStore = create(set => ({
    ready: true, S: {},
    update: mut => set(s => {
      const S = structuredClone(s.S)
      mut(S)
      return { S }
    }),
  }))
  return { useStore, DEF: {} }
})

const { WrappedLayer } = await import('./WrappedEntry.jsx')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const server = 'https://budboost.example'
const english = `Your 2026 in ${BUD_BRANDING ? 'BudBoost' : 'openGym'} is ready 🎉`
const portuguese = `Seu 2026 no ${BUD_BRANDING ? 'BudBoost' : 'openGym'} está pronto 🎉`
const due = new Date(2026, 11, 1, 18)
const phone = () => useStore.getState().S.wrapped?.phone ?? null
let root, host, pending, tap

const show = () => act(() => root.render(<MemoryRouter><WrappedLayer ready /></MemoryRouter>))
const language = lang => act(async () => { await setLang(lang) })
const selectProfile = (id, S = {}, origin = server) => useStore.setState({
  user: { id }, sync: { server: origin },
  config: null, storedAppAccess: null,
  S: { workouts: [{ id: 'w1', d: '2026-04-04' }], wrapped: { opened: [2025], phone: null }, ...S },
})
const publishAccess = (tier, expiresAt = null, cached = false) => {
  const appAccess = {
    userId: useStore.getState().user.id, tier, expiresAt,
    historyDays: tier === 'free' ? 30 : null,
    exerciseCatalog: tier === 'free' ? 'basic' : 'full',
    dailyExerciseLimit: tier === 'free' ? 2 : null,
  }
  useStore.setState({ config: cached ? null : { signed_in: true, appAccess }, storedAppAccess: cached ? appAccess : null })
}

function deferSchedule() {
  let settle
  native.schedule.mockImplementationOnce(({ notifications: [notice] }) => new Promise(resolve => {
    settle = () => { pending = notice; resolve() }
  }))
  return () => settle?.()
}

beforeEach(async () => {
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 10, 22))
  native.checkPermissions.mockResolvedValue({ display: 'granted' })
  native.getPending.mockImplementation(async () => ({ notifications: pending ? [pending] : [] }))
  native.schedule.mockImplementation(async ({ notifications: [notice] }) => { pending = notice })
  native.cancel.mockImplementation(async () => { pending = null })
  native.addListener.mockImplementation(async (_event, handle) => { tap = handle; return { remove() {} } })
  pending = null
  tap = null
  selectProfile('first')
  useWrappedUI.getState().close()
  await setLang('en')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  await setLang('en')
  vi.useRealTimers()
})
afterAll(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('replaces the scheduled copy after the actual dictionary loads, keeping the ID, date and saved year', async () => {
  await show()
  await vi.waitFor(() => expect(phone()).toBe(2026))
  expect(pending).toMatchObject({ id: NOTIFY_ID, title: english, schedule: { at: due }, extra: { wrapped: 2026 } })
  const original = pending
  await language('pt-BR')
  await vi.waitFor(() => expect(pending.title).toBe(portuguese))
  expect(pending).toMatchObject({ id: original.id, schedule: { at: due }, extra: original.extra })
  expect(useStore.getState().S.wrapped).toMatchObject({ phone: 2026, opened: [2025] })
  expect(native.schedule).toHaveBeenCalledTimes(2)
  expect(native.cancel).not.toHaveBeenCalled()
  expect(native.requestPermissions).not.toHaveBeenCalled()
})

it('lets the newest language replace an in-flight schedule without writing the intermediate language', async () => {
  const finish = deferSchedule()
  try {
    await show()
    await vi.waitFor(() => expect(native.schedule).toHaveBeenCalledTimes(1))
    await language('es')
    await language('pt-BR')
    expect(native.schedule).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    await vi.waitFor(() => expect(pending?.title).toBe(portuguese))
    expect(native.schedule.mock.calls.map(([p]) => p.notifications[0].title)).toEqual([english, portuguese])
    expect(phone()).toBe(2026)
  } finally { finish() }
})

it('upgrades an identifiable legacy Wrapped notice only through an eligible schedule', async () => {
  pending = { id: NOTIFY_ID, title: english, schedule: { at: due }, extra: { wrapped: 2026 } }
  await language('pt-BR')
  await show()
  await vi.waitFor(() => expect(pending.title).toBe(portuguese))
  expect(pending).toMatchObject({ id: NOTIFY_ID, schedule: { at: due }, extra: {
    wrapped: 2026, wrappedOwner: wrappedNotificationOwner('first', server),
  } })
})

it('cancels a confirmed profile’s notification when Motivation is switched off during the bridge call', async () => {
  const finish = deferSchedule()
  try {
    await show()
    await vi.waitFor(() => expect(native.schedule).toHaveBeenCalledTimes(1))
    act(() => useStore.getState().update(s => { s.modules = { motivation: false } }))
    expect(native.cancel).not.toHaveBeenCalled()
    await act(async () => finish())
    await vi.waitFor(() => expect(native.cancel).toHaveBeenCalledWith({ notifications: [{ id: NOTIFY_ID }] }))
    expect(pending).toBeNull()
    expect(phone()).toBeNull()
    expect(native.schedule).toHaveBeenCalledTimes(1)
  } finally { finish() }
})

it.each([false, true])('does not take another profile’s ID even if the new profile opts in (%s)', async enabled => {
  pending = { id: NOTIFY_ID, schedule: { at: due }, extra: { wrapped: 2026, wrappedOwner: wrappedNotificationOwner('first', server) } }
  const original = pending
  selectProfile('next', { wrappedNotify: enabled })
  await show()
  await vi.waitFor(() => expect(native.getPending).toHaveBeenCalledOnce())
  expect(native.cancel).not.toHaveBeenCalled()
  expect(native.schedule).not.toHaveBeenCalled()
  expect(pending).toBe(original)
  expect(phone()).toBeNull()
})

it('does not mark another profile or open its recap when the old notification arrives after a switch', async () => {
  const finish = deferSchedule()
  try {
    await show()
    await vi.waitFor(() => expect(native.schedule).toHaveBeenCalledTimes(1))
    const oldTap = tap
    const notice = native.schedule.mock.calls[0][0].notifications[0]
    act(() => selectProfile('next', { workouts: [] }))
    await act(async () => finish())
    await vi.waitFor(() => expect(native.cancel).toHaveBeenCalledWith({ notifications: [{ id: NOTIFY_ID }] }))
    await vi.waitFor(() => expect(tap).not.toBe(oldTap))
    act(() => oldTap({ notification: notice, actionId: 'tap' }))
    act(() => tap({ notification: notice, actionId: 'tap' }))
    act(() => tap({ notification: { id: NOTIFY_ID, extra: { wrapped: 2026 } }, actionId: 'tap' }))
    expect(phone()).toBeNull()
    expect(useWrappedUI.getState().year).toBeNull()
    expect(native.schedule).toHaveBeenCalledTimes(1)
    const own = { ...notice, extra: { wrapped: 2026, wrappedOwner: wrappedNotificationOwner('next', server) } }
    await act(async () => tap({ notification: own, actionId: 'tap' }))
    expect(useWrappedUI.getState().year).toBe(2026)
  } finally { finish() }
})

it('never asks for permission or schedules after the original cutoff', async () => {
  native.checkPermissions.mockResolvedValueOnce({ display: 'denied' })
  await show()
  await vi.waitFor(() => expect(native.checkPermissions).toHaveBeenCalledOnce())
  expect(native.schedule).not.toHaveBeenCalled()
  vi.setSystemTime(due)
  await language('pt-BR')
  await vi.waitFor(() => expect(native.checkPermissions).toHaveBeenCalledTimes(2))
  expect(native.schedule).not.toHaveBeenCalled()
  expect(native.requestPermissions).not.toHaveBeenCalled()
})

it.each([
  ['Grátis', 'free', null, false],
  ['Essencial até às 17h', 'essential', due.getTime() - 3_600_000, false],
  ['Essencial até o início do aviso', 'essential', due.getTime(), false],
  ['Essencial até o início do aviso, pelo cache da conta', 'essential', due.getTime(), true],
])('does not schedule Wrapped for %s', async (_label, tier, expiresAt, cached) => {
  publishAccess(tier, expiresAt, cached)
  await show()
  await vi.waitFor(() => expect(native.getPending).toHaveBeenCalledOnce())
  expect(native.schedule).not.toHaveBeenCalled()
  expect(native.cancel).not.toHaveBeenCalled()
  expect(phone()).toBeNull()
})

it('cancels the owner’s notice after losing access and schedules again when the renewed cycle covers the original time', async () => {
  publishAccess('essential', due.getTime() + 60_000)
  await show()
  await vi.waitFor(() => expect(phone()).toBe(2026))
  const ownNotice = pending
  act(() => publishAccess('free'))
  await vi.waitFor(() => expect(phone()).toBeNull())
  expect(native.cancel).toHaveBeenCalledExactlyOnceWith({ notifications: [{ id: NOTIFY_ID }] })
  expect(pending).toBeNull()

  act(() => publishAccess('essential', due.getTime() + 1))
  await vi.waitFor(() => expect(phone()).toBe(2026))
  expect(native.schedule).toHaveBeenCalledTimes(2)
  expect(pending).toMatchObject({ id: ownNotice.id, schedule: { at: due }, extra: ownNotice.extra })
})

it('does not leave an in-flight notice armed when the new end of the paid cycle is exactly the firing time', async () => {
  const finish = deferSchedule()
  try {
    publishAccess('essential', due.getTime() + 60_000)
    await show()
    await vi.waitFor(() => expect(native.schedule).toHaveBeenCalledOnce())
    act(() => publishAccess('essential', due.getTime()))
    expect(native.cancel).not.toHaveBeenCalled()
    await act(async () => finish())
    await vi.waitFor(() => expect(native.cancel).toHaveBeenCalledExactlyOnceWith({ notifications: [{ id: NOTIFY_ID }] }))
    expect(pending).toBeNull()
    expect(phone()).toBeNull()
  } finally { finish() }
})

it('preserves a notice linked to another account while enforcing the current plan', async () => {
  pending = { id: NOTIFY_ID, schedule: { at: due }, extra: { wrapped: 2026, wrappedOwner: wrappedNotificationOwner('other', server) } }
  const foreign = pending
  publishAccess('free')
  await show()
  await vi.waitFor(() => expect(native.getPending).toHaveBeenCalledOnce())
  expect(native.schedule).not.toHaveBeenCalled()
  expect(native.cancel).not.toHaveBeenCalled()
  expect(pending).toBe(foreign)
})

it('does not open an old notice for an owner whose current plan limits history', async () => {
  publishAccess('free')
  await show()
  await vi.waitFor(() => expect(tap).toBeTypeOf('function'))
  const extra = { wrapped: 2026, wrappedOwner: wrappedNotificationOwner('first', server) }
  await act(async () => tap({ notification: { id: NOTIFY_ID, extra }, actionId: 'tap' }))
  expect(useWrappedUI.getState().year).toBeNull()
})

it.each(['held', 'auth'])('holds a web push link and hides an existing story while profile access is %s', async blocked => {
  function Path() {
    const { pathname, search } = useLocation()
    return <output>{pathname + search}</output>
  }
  useStore.setState({ sync: { server, [blocked]: true } })
  useWrappedUI.getState().open(2025)
  await act(async () => root.render(<MemoryRouter initialEntries={['/stats?wrapped=2026']}>
    <Path /><WrappedLayer ready />
  </MemoryRouter>))
  expect(host.querySelector('output').textContent).toBe('/stats?wrapped=2026')
  expect(host.querySelector('[data-wrapped-story]')).toBeNull()
  expect(useWrappedUI.getState().year).toBe(2025)
  expect(native.schedule).not.toHaveBeenCalled()

  await act(async () => useStore.setState({ sync: { server } }))
  expect(host.querySelector('output').textContent).toBe('/stats')
  expect(useWrappedUI.getState().year).toBe(2026)
})
