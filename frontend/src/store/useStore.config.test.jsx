// @vitest-environment happy-dom
// /api/config is what tells a client whether the server offers the Coach (and guest mode).
// loadConfig() caches it for a boot; refreshConfig() always asks — the Coach setup screen on a
// paired phone relies on that, because the admin may have switched the Coach on since boot.
// The bug this pins: the phone never fetched it at all, and said "your server has no Coach
// enabled" to a server whose admin was looking at a green test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ base: null, enabled: false, readJsonFile: vi.fn(), nativeSave: vi.fn(),
  nativeReadMirror: vi.fn(), writeJsonFile: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: vi.fn(), serverConfig: vi.fn(), setAccessHeaders: vi.fn() }))
vi.mock('../lib/budboost.js', () => ({ get BUDBOOST_SERVER() { return native.base } }))
vi.mock('../lib/remote.js', async importOriginal => ({ ...await importOriginal(), loadRemote: async () => null }))
vi.mock('../lib/mobile.js', async importOriginal => ({
  ...await importOriginal(),
  get MOBILE() { return native.enabled },
  readJsonFile: native.readJsonFile, nativeSave: native.nativeSave, nativeReadMirror: native.nativeReadMirror, writeJsonFile: native.writeJsonFile
}))

import { api, serverConfig } from '../lib/api.js'
import { DEF, useStore } from './useStore.js'

const adoptProfile = useStore.getState().adoptProfile
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  api.mockReset()
  serverConfig.mockReset()
  native.enabled = false
  native.base = null
  native.readJsonFile.mockReset().mockResolvedValue(null)
  native.nativeSave.mockReset().mockResolvedValue(true)
  native.nativeReadMirror.mockReset().mockResolvedValue(null)
  native.writeJsonFile.mockReset().mockResolvedValue(true)
  localStorage.clear()
  useStore.setState({ config: null })
})
afterEach(() => {
  useStore.getState().setUser(null)
  useStore.setState({ config: null, adoptProfile, needsMobileOnboarding: false, permSteps: false, S: structuredClone(DEF) })
  localStorage.clear()
})

describe('server config', () => {
  it('loadConfig fetches once and then answers from the cache', async () => {
    api.mockResolvedValue({ invite_only: true, allow_guest: false, coach: { enabled: true } })
    expect(await useStore.getState().loadConfig()).toEqual({ invite_only: true, allow_guest: false, coach: { enabled: true } })
    expect(await useStore.getState().loadConfig()).toMatchObject({ coach: { enabled: true } })
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/config')
  })

  it('refreshConfig always asks the server, so a Coach switched on after boot is seen', async () => {
    api.mockResolvedValueOnce({ invite_only: true, allow_guest: false })
    await useStore.getState().loadConfig()
    expect(useStore.getState().config.coach).toBeUndefined()

    api.mockResolvedValueOnce({ invite_only: true, allow_guest: false, coach: { enabled: true, provider: 'anthropic' } })
    await useStore.getState().refreshConfig()
    expect(useStore.getState().config.coach.enabled).toBe(true)
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('a sign-in re-asks only when the held copy was fetched without a session', async () => {
    // GET /api/config carries a `coach` key only for a session — the block, or null on an
    // instance with no Coach (api/server.js). So no key means the copy came back
    // unauthenticated, and coachAvailable() hangs every Coach entry point off that block.
    localStorage.clear()
    api.mockResolvedValueOnce({ invite_only: false, allow_guest: true })
    await useStore.getState().loadConfig()
    expect(useStore.getState().config.coach).toBeUndefined()

    api.mockResolvedValueOnce({ invite_only: false, allow_guest: true, coach: { enabled: true, provider: 'compatible' } })
    useStore.getState().setUser({ id: 'u1', name: 'A' })
    await vi.waitFor(() => expect(useStore.getState().config.coach.enabled).toBe(true))
    expect(api).toHaveBeenCalledTimes(2)

    // A copy that carries the key was made for a session and is already the right answer.
    useStore.getState().setUser({ id: 'u1', name: 'A' })
    expect(api).toHaveBeenCalledTimes(2)

    // Including on an instance with no Coach at all, where the key is null — this is the case
    // that used to re-ask on every sign-in, and on every boot of a signed-in browser.
    useStore.setState({ config: { invite_only: false, allow_guest: true, coach: null } })
    useStore.getState().setUser({ id: 'u1', name: 'A' })
    expect(api).toHaveBeenCalledTimes(2)
    useStore.setState({ user: null })
    localStorage.clear()
  })

  it('two callers asking at once make one request', async () => {
    // Signing in re-asks and the pairing flow awaits a refresh of its own right after it, so
    // both used to go out. It is one answer.
    api.mockResolvedValue({ invite_only: false, allow_guest: true, coach: null })
    const [a, b] = await Promise.all([useStore.getState().refreshConfig(), useStore.getState().refreshConfig()])
    expect(api).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)

    // Not a cache, though: the next caller gets a fresh answer, which is the whole point of
    // refreshConfig — an admin can switch the Coach on while a phone sits on the setup screen.
    await useStore.getState().refreshConfig()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('an unreachable server leaves the cached config alone', async () => {
    useStore.setState({ config: { coach: { enabled: true } } })
    api.mockRejectedValueOnce(new Error('offline'))
    expect(await useStore.getState().refreshConfig()).toBeNull()
    expect(useStore.getState().config.coach.enabled).toBe(true)
  })

  it('keeps the app access of the same owner offline and clears it when the pilot is removed', async () => {
    const owner = { id: 'a', name: 'Ana' }
    const appAccess = { userId: owner.id, tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null }
    useStore.getState().setUser(owner, { refresh: false })
    api.mockResolvedValueOnce({ signed_in: true, coach: null, appAccess })
    await useStore.getState().refreshConfig()
    expect(useStore.getState().storedAppAccess).toEqual(appAccess)

    useStore.getState().setUser(null)
    expect(useStore.getState().storedAppAccess).toBeNull()
    useStore.getState().setUser({ id: 'b' }, { refresh: false })
    expect(useStore.getState().storedAppAccess).toBeNull()
    useStore.getState().setUser(owner, { refresh: false })
    api.mockRejectedValueOnce(new Error('offline'))
    await useStore.getState().refreshConfig()
    expect(useStore.getState().storedAppAccess).toEqual(appAccess)

    api.mockResolvedValueOnce({ signed_in: true, coach: null })
    await useStore.getState().refreshConfig()
    expect(useStore.getState().storedAppAccess).toBeNull()
    expect(localStorage.getItem('budboost_app_access_v1')).toBeNull()
  })

  it('preserves a cookie-authenticated web boot answer before the identity is loaded', async () => {
    const config = { signed_in: true, invite_only: true, coach: null, trainers: { roles: ['trainer'] } }
    api.mockResolvedValue(config)
    await useStore.getState().loadConfig()
    useStore.getState().setUser({ id: 'a' })
    expect(api).toHaveBeenCalledTimes(1)
    expect(useStore.getState().config).toEqual(config)
  })

  it('keeps login fields and drops account capabilities on account switch, even if the reload fails', async () => {
    const login = { invite_only: true, password_login: true, oidc: { label: 'Entrar' }, default_lang: 'pt-BR' }
    const first = { ...login, signed_in: true, coach: null, trainers: { roles: ['trainer'] }, billing: { personalSandbox: true } }
    useStore.getState().setUser({ id: 'a' })
    api.mockResolvedValueOnce(first)
    await useStore.getState().refreshConfig()
    api.mockRejectedValueOnce(new Error('offline'))
    useStore.getState().setUser({ id: 'b' })
    expect(useStore.getState().config).toEqual(login)
    expect(await useStore.getState().refreshConfig()).toBeNull()
    expect(api).toHaveBeenCalledTimes(2)
    expect(useStore.getState().config).toEqual(login)
  })

  it('drops private capabilities when the account changes in another tab', async () => {
    const login = { invite_only: true, password_login: true }
    useStore.getState().setUser({ id: 'a' })
    api.mockResolvedValueOnce({ ...login, signed_in: true, coach: null, billing: { personalSandbox: true } })
    await useStore.getState().refreshConfig()
    localStorage.setItem('gym_owner', 'b')
    window.dispatchEvent(new StorageEvent('storage', { key: 'gym_owner', newValue: 'b' }))
    expect(useStore.getState().user).toBeNull()
    expect(useStore.getState().config).toEqual(login)
  })
})

describe('BudBoost mobile sign-in config', () => {
  const base = 'https://budboost.com.br'
  const user = { id: 'a', name: 'Ana' }
  const publicConfig = { signed_in: false, password_login: true, invite_only: false, default_lang: 'de' }
  const authenticated = { ...publicConfig, signed_in: true, default_lang: 'pt-BR', coach: null,
    challenges: { enabled: true }, buddy: { enabled: true } }
  const launch = state => useStore.getState().afterConnect(state, base, vi.fn())

  beforeEach(() => {
    native.enabled = true
    native.base = base
    useStore.setState({ adoptProfile: vi.fn(async () => {}) })
  })

  it('finishes a signed-out launch after reading the mirror even while the public configuration is pending', async () => {
    const mirror = deferred()
    const guest = deferred()
    native.nativeReadMirror.mockReturnValueOnce(mirror.promise)
    serverConfig.mockReturnValueOnce(guest.promise)
    useStore.setState({ ready: false, user: null, S: structuredClone(DEF) })
    const boot = useStore.getState().boot()
    try {
      await vi.waitFor(() => expect(native.nativeReadMirror).toHaveBeenCalledOnce())
      expect(useStore.getState().ready).toBe(false)
      expect(serverConfig).not.toHaveBeenCalled()
      mirror.resolve(null)
      await vi.waitFor(() => expect(serverConfig).toHaveBeenCalledExactlyOnceWith(base))
      expect(useStore.getState()).toMatchObject({ ready: true, needsMobileOnboarding: true, user: null, config: null })
      const sameRequest = useStore.getState().loadConfig()
      guest.resolve(publicConfig)
      expect(await sameRequest).toEqual(publicConfig)
      expect(useStore.getState().config).toEqual(publicConfig)
      expect(serverConfig).toHaveBeenCalledOnce()
    } finally {
      mirror.resolve(null)
      guest.resolve(publicConfig)
      await boot
    }
  })

  it('requests the signed-in configuration once before adopting a fresh profile', async () => {
    serverConfig.mockResolvedValueOnce(publicConfig)
    api.mockImplementation(async () => {
      expect(useStore.getState().user).toEqual(user)
      expect(useStore.getState().sync.server).toBe(base)
      return authenticated
    })
    await useStore.getState().loadConfig()
    await launch(user)
    expect(serverConfig).toHaveBeenCalledExactlyOnceWith(base)
    expect(api).toHaveBeenCalledExactlyOnceWith('/api/config')
    expect(useStore.getState().config).toEqual(authenticated)
    expect(useStore.getState().adoptProfile).toHaveBeenCalledOnce()
  })

  it.each(['before', 'after'])('ignores a public response completing %s the authenticated response', async order => {
    const guest = deferred()
    const auth = deferred()
    serverConfig.mockReturnValueOnce(guest.promise)
    api.mockReturnValue(auth.promise)
    const loginConfig = useStore.getState().loadConfig()
    const connecting = launch(user)
    try {
      expect(api).toHaveBeenCalledExactlyOnceWith('/api/config')
      if (order === 'before') {
        guest.resolve(publicConfig)
        expect(await loginConfig).toBeNull()
        expect(useStore.getState().adoptProfile).not.toHaveBeenCalled()
      }
      const second = useStore.getState().refreshConfig()
      expect(api).toHaveBeenCalledTimes(1)
      auth.resolve(authenticated)
      expect(await second).toEqual(authenticated)
      await connecting
      guest.resolve(publicConfig)
      expect(await loginConfig).toBeNull()
      expect(useStore.getState().config).toEqual(authenticated)
      expect(localStorage.getItem('gym_default_lang')).toBe('pt-BR')
    } finally {
      guest.resolve(publicConfig)
      auth.resolve(authenticated)
      await connecting
    }
  })

  it('drops a previous server’s configuration before requesting the newly paired server', async () => {
    const appAccess = { userId: user.id, tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null }
    api.mockResolvedValueOnce({ ...authenticated, appAccess }).mockRejectedValueOnce(new Error('offline'))
    await launch(user)
    expect(useStore.getState().storedAppAccess).toEqual(appAccess)
    await useStore.getState().afterConnect(user, 'https://other.example', vi.fn())
    expect(useStore.getState().sync.server).toBe('https://other.example')
    expect(useStore.getState().config).toBeNull()
    expect(useStore.getState().storedAppAccess).toBeNull()
  })

  it('a sign-out during config prevents an old pairing from adopting or finishing onboarding', async () => {
    const auth = deferred()
    api.mockReturnValueOnce(auth.promise)
    serverConfig.mockResolvedValueOnce(publicConfig)
    useStore.setState({ needsMobileOnboarding: true })
    const connecting = launch(user)
    useStore.getState().setUser(null)
    await useStore.getState().refreshConfig()
    auth.resolve(authenticated)
    await connecting
    expect(useStore.getState().config).toEqual(publicConfig)
    expect(useStore.getState().adoptProfile).not.toHaveBeenCalled()
    expect(useStore.getState().needsMobileOnboarding).toBe(true)
  })

  it.each(['adoption', 'mirror'])('does not finish onboarding after sign-out during %s', async step => {
    const wait = deferred()
    const running = step === 'adoption' ? useStore.getState().adoptProfile : native.nativeSave
    running.mockReturnValueOnce(wait.promise)
    api.mockResolvedValueOnce(authenticated)
    useStore.setState({ needsMobileOnboarding: true })
    const connecting = launch(user)
    try {
      await vi.waitFor(() => expect(running).toHaveBeenCalledOnce())
      useStore.getState().setUser(null)
    } finally {
      wait.resolve(true)
      await connecting
    }
    expect(useStore.getState().needsMobileOnboarding).toBe(true)
    expect(useStore.getState().permSteps).toBe(false)
  })

  it('does not let an earlier sign-in waiting for durable storage change the new pairing', async () => {
    api.mockResolvedValue(authenticated)
    await launch(user)
    // The previous owner still holds a workout when switching to another account.
    useStore.setState({ S: { ...useStore.getState().S, workouts: [{ id: 'workout-a', d: '2026-12-05', entries: [] }] } })
    const saved = deferred()
    native.readJsonFile.mockReturnValueOnce(saved.promise)
    const old = useStore.getState().afterConnect({ id: 'b' }, 'https://stale.example', vi.fn())
    const current = useStore.getState().afterConnect({ id: 'c' }, 'https://current.example', vi.fn())
    saved.resolve(null)
    await Promise.all([old, current])
    expect(native.readJsonFile).toHaveBeenCalledWith('opengym-stash.json')
    expect(useStore.getState().user.id).toBe('c')
    expect(useStore.getState().sync.server).toBe('https://current.example')
    expect(api).toHaveBeenCalledTimes(2)
  })
})
