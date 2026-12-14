// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import DailyWorkoutQuota from './DailyWorkoutQuota.jsx'

const mocked = vi.hoisted(() => ({ state: null, api: vi.fn() }))
vi.mock('../store/useStore.js', () => ({ useStore: select => select(mocked.state) }))
vi.mock('../lib/api.js', () => ({ api: mocked.api }))
vi.mock('../lib/exercises.js', () => ({ canonicalExId: id => id === 'legacy-supino' ? '0025' : id, allExercises: () => [], CATALOGUE: [], isCustomEx: () => false }))
vi.mock('../lib/i18n.js', () => ({ getLang: () => 'pt-BR', useLang: () => 'pt-BR' }))

const today = '2026-12-13'
const yesterday = '2026-12-12'
const workout = (id, set = { done: true }, d = today) => ({ d, entries: [{ id, sets: [set] }] })
const saved = (used, date = today) => ({ date, used, limit: 2, remaining: Math.max(0, 2 - used), rev: 3 })
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

let host, root, online
const render = (date = today) => act(async () => { root.render(<DailyWorkoutQuota date={date} />) })
const session = (id, tier = 'free') => {
  mocked.state.user = { id }
  mocked.state.config = { appAccess: { userId: id, tier, dailyExerciseLimit: tier === 'free' ? 2 : null, expiresAt: Date.now() + 60_000 } }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  online = true
  vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocked.state = { ready: true, S: { workouts: [] }, sync: { status: 'ok', lastSynced: 30, server: 'https://example.test' } }
  mocked.api.mockReset()
  session('first-user')
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('shows the account quota separately from a workout still waiting on this device', async () => {
  mocked.state.S.workouts = [workout('0025'), workout('legacy-supino'), workout('0274'), workout('0043', { done: true, phase: 'warmup' })]
  mocked.state.sync.status = 'pending'
  mocked.api.mockResolvedValue(saved(1))
  await render()

  expect(mocked.api).toHaveBeenCalledExactlyOnceWith(`/api/workouts/daily-quota?date=${today}`)
  expect(host.textContent).toContain('Sincronizado · 1 de 2 exercícios · 1 vaga restante')
  expect(host.textContent).toContain('Neste aparelho · 2 de 2 exercícios · 0 vagas restantes')

  mocked.state.sync = { ...mocked.state.sync, lastSynced: 31, status: 'ok' }
  mocked.api.mockResolvedValue(saved(2))
  await render()
  expect(mocked.api).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('Sincronizado · 2 de 2 exercícios')
  expect(host.textContent).not.toContain('Neste aparelho')
})

it('uses the selected workout date offline and checks the server after reconnecting', async () => {
  mocked.state.S.workouts = [workout('0025'), workout('0274', { done: true }, yesterday)]
  online = false
  mocked.api.mockResolvedValue(saved(1, yesterday))
  await render(yesterday)
  expect(mocked.api).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Neste aparelho · 1 de 2 exercícios')

  await act(async () => { online = true; window.dispatchEvent(new Event('online')) })
  expect(mocked.api).toHaveBeenCalledExactlyOnceWith(`/api/workouts/daily-quota?date=${yesterday}`)
  expect(host.textContent).toContain('Sincronizado · 1 de 2 exercícios')
})

it('discards delayed results from a former account and a former date', async () => {
  const first = deferred()
  const second = deferred()
  mocked.api.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(saved(0, yesterday))
  await render()
  session('second-user')
  await render()
  await render(yesterday)
  await act(async () => { first.resolve(saved(2)); second.resolve(saved(1)) })

  expect(mocked.api).toHaveBeenCalledTimes(3)
  expect(host.textContent).toContain('Sincronizado · 0 de 2 exercícios')
  expect(host.textContent).not.toContain('Sincronizado · 2 de 2 exercícios')
  expect(host.textContent).not.toContain('Sincronizado · 1 de 2 exercícios')
})

it('leaves the quota hidden for unlimited plans and when the server reports that it no longer applies', async () => {
  session('first-user', 'essential')
  await render()
  expect(host.textContent).toBe('')
  expect(mocked.api).not.toHaveBeenCalled()

  session('first-user')
  mocked.api.mockRejectedValue(Object.assign(new Error(), { status: 404, code: 'workout-quota-unavailable' }))
  await render()
  expect(mocked.api).toHaveBeenCalledOnce()
  expect(host.textContent).toBe('')
})

it('does not read or display counts while account adoption or authentication is unresolved', async () => {
  mocked.api.mockResolvedValue(saved(1))
  mocked.state.S.workouts = [workout('0025')]
  for (const flags of [
    { held: true, auth: false, status: 'offline' },
    { held: true, auth: false, status: 'error' },
    { held: false, auth: true, status: 'offline' },
  ]) {
    mocked.state.sync = { ...mocked.state.sync, ...flags }
    await render()
    expect(host.textContent).toBe('')
  }
  expect(mocked.api).not.toHaveBeenCalled()

  mocked.state.sync = { ...mocked.state.sync, held: false, auth: false, status: 'ok' }
  await render()
  expect(mocked.api).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('Sincronizado · 1 de 2 exercícios')
})
