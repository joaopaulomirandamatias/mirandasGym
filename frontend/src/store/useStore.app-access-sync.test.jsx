// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../lib/api.js', () => ({ api: vi.fn() }))

import { api } from '../lib/api.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { editCompletedSession } from '../lib/session-edit.js'
import { DEF, useStore } from './useStore.js'

const owner = { id: 'account-a', name: 'Ana' }
const config = { coach: null, signed_in: true, appAccessSync: true }
const free = { userId: owner.id, tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null }
const essential = { userId: owner.id, tier: 'essential', exerciseCatalog: 'full', dailyExerciseLimit: null, historyDays: null, expiresAt: Date.now() + 60_000 }
const revision = { rev: 2, wid: 'remote-write' }
const retained = { id: 'offline-training', d: '2026-09-01', entries: [{ id: '0025', sets: [{ done: true }] }] }
const revisionPath = '/api/data/rev?appAccess=1'

function serveAccess(appAccess) {
  return { ...revision, appAccess, buddyProgressAnalysis: appAccess?.tier !== 'free' }
}

function defer() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function connect(appAccess = free) {
  localStorage.setItem('gym_owner', owner.id)
  useStore.getState().setUser(owner, { refresh: false })
  useStore.setState({ S: { ...structuredClone(DEF), _ts: 100 }, ready: true })
  localStorage.setItem('gym_sync', JSON.stringify({ ...revision, ts: 100 }))
  api.mockResolvedValueOnce({ ...config, appAccess, ...(appAccess.tier === 'free' ? {} : { buddyProgressAnalysis: true }) })
  await useStore.getState().refreshConfig()
  api.mockClear()
}

async function bootWithoutConfig() {
  api.mockRejectedValueOnce(new Error('config unavailable'))
    .mockResolvedValueOnce({ user: owner })
    .mockResolvedValueOnce({ rev: revision.rev,
      state: { ...structuredClone(DEF), _ts: 100, _wid: revision.wid, workouts: [retained] } })
  await useStore.getState().boot()
  expect(useStore.getState()).toMatchObject({ ready: true, user: owner, config: null })
  expect(JSON.parse(localStorage.getItem('gym_sync'))).toEqual({ ...revision, ts: 100 })
  api.mockClear()
}

function poll() {
  window.dispatchEvent(new Event('online'))
  return vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  api.mockReset()
})

afterEach(() => {
  useStore.getState().setUser(null)
  useStore.setState({ config: null, ready: false, S: structuredClone(DEF) })
  localStorage.clear()
  vi.useRealTimers()
})

it('recovers the missing opening config through sync, coalescing concurrent retries without changing the workout revision', async () => {
  await bootWithoutConfig()
  expect(currentAppAccess(useStore.getState())).toBeNull()

  api.mockResolvedValueOnce(revision).mockRejectedValueOnce(new Error('config still unavailable'))
  await poll()
  expect(api.mock.calls).toEqual([['/api/data/rev'], ['/api/config']])
  expect(useStore.getState()).toMatchObject({ user: owner, config: null })

  api.mockClear()
  const recovery = defer()
  api.mockImplementation(async route => route === '/api/config' ? recovery.promise : revision)
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
  expect(api.mock.calls.filter(([route]) => route === '/api/config')).toHaveLength(1)
  recovery.resolve({ ...config, appAccess: essential })
  await vi.advanceTimersByTimeAsync(0)
  expect(currentAppAccess(useStore.getState())).toEqual(essential)
  expect(useStore.getState().S.workouts).toEqual([retained])
  expect(JSON.parse(localStorage.getItem('gym_sync'))).toEqual({ ...revision, ts: 100 })

  api.mockReset()
  api.mockResolvedValueOnce(serveAccess(essential))
  await poll()
  expect(api.mock.calls).toEqual([[revisionPath]])
})

it('ignores a delayed recovery from the previous account and separates its workout history', async () => {
  await bootWithoutConfig()
  const recovery = defer()
  api.mockResolvedValueOnce(revision).mockReturnValueOnce(recovery.promise)
  await poll()
  expect(api.mock.calls).toEqual([['/api/data/rev'], ['/api/config']])

  useStore.getState().setUser(null)
  const nextOwner = { id: 'account-b', name: 'Caio' }
  useStore.getState().setUser(nextOwner, { refresh: false })
  api.mockResolvedValueOnce(config)
  await useStore.getState().refreshConfig()
  recovery.resolve({ ...config, appAccess: essential })
  await vi.advanceTimersByTimeAsync(0)

  expect(useStore.getState()).toMatchObject({ user: nextOwner, config, storedAppAccess: null })
  expect(useStore.getState().config).not.toHaveProperty('appAccess')
  expect(useStore.getState().S.workouts).toEqual([])
  expect(currentAppAccess(useStore.getState())).toBeNull()
  expect(localStorage.getItem('budboost_app_access_v1')).toBeNull()
})

it('clears a cached paid plan when the recovered config omits access for the same signed-in account', async () => {
  await connect(essential)
  useStore.getState().setUser(null)
  useStore.setState({ config: null, ready: false })
  await bootWithoutConfig()
  expect(currentAppAccess(useStore.getState())).toEqual(essential)

  api.mockResolvedValueOnce(revision).mockResolvedValueOnce(config)
  await poll()
  expect(api.mock.calls).toEqual([[revisionPath], ['/api/config']])
  expect(useStore.getState().user).toEqual(owner)
  expect(currentAppAccess(useStore.getState())).toBeNull()
  expect(localStorage.getItem('budboost_app_access_v1')).toBeNull()
})

it('sees payment, reversal and renewal in the same session with the same workout revision', async () => {
  await connect()
  for (const access of [essential, free, { ...essential, expiresAt: essential.expiresAt + 60_000 }]) {
    api.mockResolvedValueOnce(serveAccess(access))
    await poll()
    expect(currentAppAccess(useStore.getState())).toEqual(access)
    expect(!!useStore.getState().config.buddyProgressAnalysis).toBe(access.tier === 'essential')
    expect(JSON.parse(localStorage.getItem('gym_sync'))).toEqual({ ...revision, ts: 100 })
    expect(useStore.getState().user).toEqual(owner)
  }
  expect(api.mock.calls).toEqual(Array.from({ length: 3 }, () => [revisionPath]))
})

it('keeps the plan on old or unchanged responses and clears it when the pilot is disabled', async () => {
  await connect(essential)
  const initial = useStore.getState().config
  const initialCache = useStore.getState().storedAppAccess
  for (const response of [revision, serveAccess({ ...essential }), { ...revision, appAccess: { ...free, userId: 'someone-else' } }]) {
    api.mockResolvedValueOnce(response)
    await poll()
    expect(useStore.getState().config).toBe(initial)
    expect(useStore.getState().storedAppAccess).toBe(initialCache)
  }
  api.mockResolvedValueOnce(serveAccess(null))
  await poll()
  expect(currentAppAccess(useStore.getState())).toBeNull()
  expect(useStore.getState().config).toMatchObject({ buddyProgressAnalysis: true })
  expect(localStorage.getItem('budboost_app_access_v1')).toBeNull()
})

it('sends a workout held by the old quota once the revision check sees the confirmed plan', async () => {
  await connect()
  useStore.getState().update(state => { state.workouts.push(retained) })
  api.mockRejectedValueOnce(Object.assign(new Error('quota'), { status: 422,
    data: { code: 'workout-daily-limit', conflicts: [{ date: retained.d }], ...revision } }))
  await useStore.getState().pushState()
  expect(useStore.getState().sync.workoutAccessIssue?.code).toBe('workout-daily-limit')
  expect(localStorage.getItem('gym_dirty')).toBe('1')
  api.mockClear()
  api.mockResolvedValueOnce(serveAccess(free))
  await poll()
  expect(api.mock.calls).toEqual([[revisionPath]])

  api.mockClear()
  api.mockResolvedValueOnce(serveAccess(essential))
    .mockResolvedValueOnce({ rev: revision.rev, state: { ...structuredClone(DEF), _ts: 100, _wid: revision.wid } })
    .mockResolvedValueOnce({ ok: true, rev: 3, wid: 'synced-after-confirmation' })
  await poll()
  expect(api.mock.calls.map(([route]) => route)).toEqual([revisionPath, '/api/data', '/api/data'])
  const [, put] = api.mock.calls.at(-1)
  expect(put.method).toBe('PUT')
  expect(JSON.parse(put.body)).toMatchObject({ baseRev: revision.rev, baseWid: revision.wid,
    state: { workouts: [retained] } })
  expect(useStore.getState().sync).toMatchObject({ status: 'ok', pending: false, workoutAccessIssue: null })
  expect(localStorage.getItem('gym_dirty')).toBeNull()
})

it('applies the new plan before going straight to a normal pull with local edits pending', async () => {
  await connect()
  useStore.getState().update(state => { state.restSec = 80 })
  api.mockImplementation(async (route, options) => {
    if (route === revisionPath) return serveAccess(essential)
    expect(currentAppAccess(useStore.getState())).toEqual(essential)
    return options?.method === 'PUT'
      ? { ok: true, rev: 3, wid: 'new-write' }
      : { rev: 3, state: { ...structuredClone(DEF), _ts: useStore.getState().S._ts, _wid: 'new-write', restSec: 80 } }
  })
  await poll()
  expect(api.mock.calls.map(([route, options]) => [route, options?.method || 'GET'])).toEqual([
    [revisionPath, 'GET'], ['/api/data', 'PUT'], ['/api/data', 'GET'],
  ])
  expect(localStorage.getItem('gym_dirty')).toBeNull()
})

const completedExercise = id => ({ id, sets: [{ w: 10, r: 8, done: true }] })
const paidWorkout = { id: 'paid-workout', name: 'Treino salvo', d: '2026-09-01', start: 500, end: 1500,
  entries: ['0025', '0043', '0294'].map(completedExercise) }
const workoutRevision = { rev: 3, wid: 'confirmed-workout-write' }

async function confirmPaidWorkout(workouts = [paidWorkout]) {
  await connect(essential)
  api.mockResolvedValueOnce({ rev: workoutRevision.rev, state: { ...structuredClone(DEF), workouts: structuredClone(workouts),
    _ts: 120, _wid: workoutRevision.wid, _wids: [revision.wid] } })
  await useStore.getState().pullState()
  expect(useStore.getState().S.workouts).toEqual(workouts)
  api.mockClear()
}

function editPaidWorkout(store, editEntries) {
  store.getState().update(S => {
    editCompletedSession(S, paidWorkout.id)
    editEntries(S.active.entries)
  })
}

function queueRemovalAndExpire() {
  editPaidWorkout(useStore, entries => entries.pop())
  expect(useStore.getState().saveHistoryEdit().entries.map(entry => entry.id)).toEqual(['0025', '0043'])
  vi.setSystemTime(essential.expiresAt + 1)
  expect(currentAppAccess(useStore.getState())).toEqual(free)
}

it('restores a confirmed exercise on the same date after Essencial expires and refuses a genuinely new one', async () => {
  await confirmPaidWorkout()
  queueRemovalAndExpire()
  editPaidWorkout(useStore, entries => entries.push(completedExercise('0334')))
  expect(() => useStore.getState().saveHistoryEdit()).toThrow(/2 different exercises/)
  expect(useStore.getState().S.active.entries.at(-1).id).toBe('0334')
  useStore.getState().update(S => { S.active.entries[2] = completedExercise('0294') })

  expect(useStore.getState().saveHistoryEdit().entries.map(entry => entry.id)).toEqual(['0025', '0043', '0294'])
  expect(useStore.getState().S.active).toBeNull()
  api.mockResolvedValueOnce({ ok: true, rev: 4, wid: 'restored-workout-write' })
  await useStore.getState().pushState()
  const [, request] = api.mock.calls.at(-1)
  expect(JSON.parse(request.body)).toMatchObject({ baseRev: workoutRevision.rev, baseWid: workoutRevision.wid,
    state: { workouts: [{ entries: paidWorkout.entries }] } })
})

it('keeps the same confirmed edit after reload and preserves it if a newer server revision rejects the quota', async () => {
  await confirmPaidWorkout()
  queueRemovalAndExpire()
  editPaidWorkout(useStore, entries => entries.push(completedExercise('0294')))
  useStore.getState().setUser(null)
  localStorage.setItem('gym_user', JSON.stringify(owner))
  vi.resetModules()
  const { useStore: reopened } = await import('./useStore.js')
  try {
    reopened.setState({ ready: true })
    expect(currentAppAccess(reopened.getState())).toEqual(free)
    expect(reopened.getState().S.active.editingWorkoutId).toBe(paidWorkout.id)
    expect(reopened.getState().saveHistoryEdit().entries.map(entry => entry.id)).toEqual(['0025', '0043', '0294'])

    const remote = { ...structuredClone(DEF), _ts: 140, _wid: 'newer-device-write',
      _wids: [workoutRevision.wid], workouts: [{ ...paidWorkout, entries: paidWorkout.entries.slice(0, 2), _ts: 140 }] }
    api.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, data: { rev: 4, state: remote } }))
      .mockRejectedValueOnce(Object.assign(new Error('quota'), { status: 422, code: 'workout-daily-limit',
        data: { conflicts: [{ date: paidWorkout.d, addedExerciseIds: ['0294'], workoutIds: [paidWorkout.id] }] } }))
    await reopened.getState().pushState()
    expect(api.mock.calls.map(([, request]) => JSON.parse(request.body)).map(body => [body.baseRev, body.baseWid]))
      .toEqual([[workoutRevision.rev, workoutRevision.wid], [4, 'newer-device-write']])
    expect(reopened.getState().S.workouts[0].entries.map(entry => entry.id)).toEqual(['0025', '0043', '0294'])
    expect(reopened.getState().sync).toMatchObject({ pending: true, workoutAccessIssue: { code: 'workout-daily-limit' } })
  } finally {
    reopened.getState().setUser(null)
  }
})

it('never uses another account’s confirmed workout or an unbound fingerprint to bypass local quota', async () => {
  await confirmPaidWorkout()
  const proof = JSON.parse(localStorage.getItem('gym_synced_fp'))
  const second = { id: 'account-b', name: 'Bia' }
  useStore.getState().setUser(second, { refresh: false })
  localStorage.setItem('gym_sync', JSON.stringify({ ...workoutRevision, ts: 120 }))
  useStore.setState({ ready: true, config: { ...config, appAccess: { ...free, userId: second.id } },
    S: { ...structuredClone(DEF), workouts: [{ ...structuredClone(paidWorkout), entries: paidWorkout.entries.slice(0, 2) }] } })
  editPaidWorkout(useStore, entries => entries.push(completedExercise('0294')))
  localStorage.setItem('gym_synced_fp', JSON.stringify(proof))
  expect(() => useStore.getState().saveHistoryEdit()).toThrow(/2 different exercises/)
  delete proof.workoutRevision
  localStorage.setItem('gym_synced_fp', JSON.stringify(proof))
  expect(() => useStore.getState().saveHistoryEdit()).toThrow(/2 different exercises/)
  expect(useStore.getState().S.active).not.toBeNull()
})

it('does not treat moving a workout to an already full date as a queued restoration', async () => {
  const otherDay = '2026-09-02'
  const otherWorkout = { ...paidWorkout, id: 'other-workout', d: otherDay, entries: paidWorkout.entries.slice(0, 2) }
  await confirmPaidWorkout([paidWorkout, otherWorkout])
  queueRemovalAndExpire()
  useStore.getState().update(S => { S.workouts.find(row => row.id === paidWorkout.id).d = otherDay })
  // Reopening the same account drops the in-memory confirmation. Only the scoped fingerprint remains.
  useStore.getState().setUser(null)
  useStore.getState().setUser(owner, { refresh: false })
  useStore.setState({ config: { ...config, appAccess: free } })
  editPaidWorkout(useStore, entries => entries.push(completedExercise('0294')))
  expect(() => useStore.getState().saveHistoryEdit()).toThrow(/2 different exercises/)
  expect(useStore.getState().S.active).toMatchObject({ editingWorkoutId: paidWorkout.id, d: otherDay })
})

it('does not let a concurrent config refresh overwrite a newer plan from the revision check', async () => {
  await connect()
  const stale = defer()
  api.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(serveAccess(essential))
  const refresh = useStore.getState().refreshConfig()
  await poll()
  stale.resolve({ ...config, appAccess: free, coach: { provider: 'local' } })
  await refresh
  expect(currentAppAccess(useStore.getState())).toEqual(essential)
  expect(useStore.getState().config).toMatchObject({ coach: { provider: 'local' }, buddyProgressAnalysis: true })
})

it('drops older revision answers after a newer refresh or a change of account', async () => {
  await connect()
  const delayed = defer()
  api.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({ ...config, appAccess: free })
  window.dispatchEvent(new Event('online'))
  await useStore.getState().refreshConfig()
  delayed.resolve(serveAccess(essential))
  await vi.advanceTimersByTimeAsync(0)
  expect(currentAppAccess(useStore.getState())).toEqual(free)

  const fromAnotherAccount = defer()
  api.mockReturnValueOnce(fromAnotherAccount.promise)
  window.dispatchEvent(new Event('online'))
  useStore.getState().setUser({ id: 'account-b' }, { refresh: false })
  fromAnotherAccount.resolve(serveAccess(essential))
  await vi.advanceTimersByTimeAsync(0)
  expect(currentAppAccess(useStore.getState())).toBeNull()
  expect(useStore.getState().storedAppAccess).toBeNull()
})
