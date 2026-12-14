// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ api: vi.fn(), read: vi.fn(), write: vi.fn(), clear: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: (...args) => h.api(...args), setRemoteAuth: () => {} }))
vi.mock('../lib/web-workout-recovery.js', async importOriginal => ({
  ...await importOriginal(), createWebWorkoutRecovery: () => ({ read: h.read, write: h.write, clear: h.clear }),
}))
vi.mock('./useUI.js', () => ({ useUI: { getState: () => ({ toast: () => {} }) } }))

const account = { id: 'athlete', name: 'Athlete' }
const trainee = { id: 'trainee', name: 'Trainee' }
const workout = { id: 'open-set', d: '2026-12-13', start: 10, entries: [{ id: '0025', sets: [{ w: 45, r: 8, done: true }] }] }
const complete = { ...workout, end: 30 }
const saved = () => JSON.parse(localStorage.getItem('gym_state_v1'))
const scopeKey = ({ uid, server }) => JSON.stringify([uid, server])
const server = () => location.origin
const snapshots = new Map()
const profileKey = () => scopeKey({ uid: account.id, server: server() })
const puts = () => h.api.mock.calls.filter(([path, options]) => path === '/api/data' && options?.method === 'PUT')
const authError = Object.assign(new Error('Not signed in'), { status: 401 })

let full, online, who, remote
let DEF

async function newTab() {
  vi.resetModules()
  const loaded = await import('./useStore.js')
  DEF = loaded.DEF
  return loaded.useStore
}

async function open() {
  const store = await newTab()
  await store.getState().boot()
  return store
}

function status(store, value) {
  return vi.waitFor(() => expect(store.getState().sync.localWorkoutSave).toBe(value))
}

const realSet = Storage.prototype.setItem
vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
  if (full && key === 'gym_state_v1') throw new DOMException('Quota full', 'QuotaExceededError')
  return realSet.call(this, key, value)
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('indexedDB', {})
  full = false
  online = true
  who = account
  remote = null
  localStorage.clear()
  snapshots.clear()
  localStorage.setItem('gym_user', JSON.stringify(account))
  localStorage.setItem('gym_owner', account.id)
  h.read.mockReset().mockImplementation(async scope => structuredClone(snapshots.get(scopeKey(scope)) ?? null))
  h.write.mockReset().mockImplementation(async (scope, snapshot) => {
    snapshots.set(scopeKey(scope), structuredClone(snapshot))
    return true
  })
  h.clear.mockReset().mockImplementation(async (scope, through = Infinity) => {
    const key = scopeKey(scope)
    const snapshot = snapshots.get(key)
    if (snapshot && snapshot.stamp <= through) snapshots.delete(key)
    return true
  })
  h.api.mockReset().mockImplementation(async (path, options) => {
    if (!online) throw new TypeError('Offline')
    if (path === '/api/config') return { signed_in: !!who }
    if (path === '/api/me') { if (!who) throw authError; return { user: who } }
    if (path === '/api/logout') { who = null; return { ok: true } }
    if (path === '/api/data' && options?.method === 'PUT') {
      remote = { ...JSON.parse(options.body).state, _rev: (remote?._rev || 0) + 1 }
      remote._wid = `server-${remote._rev}`
      delete remote.active
      return { ok: true, rev: remote._rev, wid: remote._wid }
    }
    if (path === '/api/data') return { state: structuredClone(remote), rev: remote?._rev || 0 }
    throw new Error('Unexpected request ' + path)
  })
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('recovers an active set and a completion across repeated offline reloads and never replays the ACK', async () => {
  let store = await open()
  store.getState().update(S => { S.active = { ...workout, entries: [{ id: '0025', sets: [{ w: 20, r: 8 }] }] } })
  expect(saved().active.entries[0].sets[0].w).toBe(20)
  full = true
  online = false
  store.getState().update(S => { S.active.entries[0].sets[0] = { w: 45, r: 8, done: true } })
  await status(store, 'recovery')

  store = await open()
  expect(store.getState().ready).toBe(true)
  expect(store.getState().S.active).toMatchObject(workout)
  store.getState().update(S => { S.active = null; S.workouts.push(structuredClone(complete)) })
  await status(store, 'recovery')
  expect(snapshots.get(profileKey())?.retiredIds).toContain(workout.id)
  expect(saved().active.id).toBe(workout.id)

  for (let i = 0; i < 2; i++) {
    store = await open()
    expect(store.getState().S.active).toBeNull()
    expect(store.getState().S.workouts).toMatchObject([complete])
  }
  online = true
  await store.getState().syncNow()
  expect(remote.workouts).toMatchObject([complete])
  expect(puts()).toHaveLength(1)
  expect(store.getState().sync).toMatchObject({ pending: false, localWorkoutSave: 'recovery', localWorkoutSaveHasOtherChanges: false })
  expect(snapshots.get(profileKey())?.workouts).toMatchObject([complete])

  online = false
  store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().S.workouts).toMatchObject([complete])
  online = true
  store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().S.workouts).toMatchObject([complete])
  expect(puts()).toHaveLength(1)

  full = false
  await store.getState().syncNow()
  expect(saved().active).toBeNull()
  expect(saved().workouts).toMatchObject([complete])
  expect(h.clear).toHaveBeenCalledWith(expect.objectContaining({ uid: account.id }), expect.any(Number))
  expect(store.getState().sync.localWorkoutSave).toBeUndefined()
})

it('keeps an offline deletion after reopening with only the emergency copy', async () => {
  let store = await open()
  const other = { ...complete, id: 'other-set' }
  store.getState().update(S => { S.workouts = [structuredClone(other)] })
  online = false
  full = true
  store.getState().update(S => { S.workouts.push(structuredClone(complete)) })
  await status(store, 'recovery')
  expect(snapshots.get(profileKey())?.workouts).toMatchObject([complete])

  store.getState().update(S => { S.workouts = S.workouts.filter(W => W.id !== complete.id) })
  const removal = store.getState().S.deleted.workouts[complete.id]
  expect(removal).toBeGreaterThan(0)
  await Promise.resolve()

  store = await open()
  expect(store.getState().S.workouts).toMatchObject([other])
  expect(store.getState().S.deleted.workouts[complete.id]).toBe(removal)
  online = true
  await store.getState().syncNow()
  expect(remote.workouts).toMatchObject([other])
  expect(remote.deleted.workouts[complete.id]).toBe(removal)
})

it('restores the deletion of the last synced workout while the primary copy is full', async () => {
  let store = await open()
  store.getState().update(S => { S.workouts = [structuredClone(complete)] })
  await store.getState().pushState()
  expect(remote.workouts).toMatchObject([complete])
  expect(saved().workouts).toMatchObject([complete])

  online = false
  full = true
  store.getState().update(S => { S.workouts = [] })
  await status(store, 'recovery')
  expect(store.getState().sync.localWorkoutSaveHasDeletions).toBe(true)
  expect(saved().workouts).toMatchObject([complete])

  store = await open()
  expect(store.getState().S.workouts).toEqual([])
  expect(store.getState().S.deleted.workouts[complete.id]).toBeGreaterThan(0)
  online = true
  await store.getState().syncNow()
  expect(remote.workouts).toEqual([])
  expect(remote.deleted.workouts[complete.id]).toBeGreaterThan(0)
})

it('restores a discarded draft as closed and leaves unrelated changes as memory only', async () => {
  let store = await open()
  store.getState().update(S => { S.active = structuredClone(workout) })
  online = false
  full = true
  store.getState().update(S => { S.active = null; S.restSec = 22 })
  await status(store, 'recovery')
  expect(store.getState().sync.localWorkoutSaveHasOtherChanges).toBe(true)

  store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().S.workouts).toEqual([])
  expect(store.getState().S.restSec).toBe(DEF.restSec)
})

it('reports an unprotected settings-only write and retries the primary save without an account', async () => {
  who = null
  localStorage.removeItem('gym_user')
  localStorage.removeItem('gym_owner')
  const store = await open()
  full = true
  store.getState().update(S => { S.restSec = 43 })
  expect(store.getState().sync.localWorkoutSave).toBe('unsafe')
  expect(h.write).not.toHaveBeenCalled()
  full = false
  await store.getState().syncNow()
  expect(saved().restSec).toBe(43)
  expect(store.getState().sync.localWorkoutSave).toBeUndefined()
})

it('reopens an intentionally resumed draft without retaining the old automatic finish', async () => {
  let store = await open()
  store.getState().update(S => { S.workouts = [structuredClone(complete)] })
  const retiredAt = Date.now() - 10
  snapshots.set(profileKey(), { stamp: retiredAt, active: null, workouts: [], retiredIds: [workout.id], retiredAt: { [workout.id]: retiredAt } })
  store = await open()
  full = true
  online = false
  store.getState().update(S => {
    S.workouts = []
    S.active = { ...structuredClone(workout), reopenedAt: Date.now() }
  })
  await status(store, 'recovery')
  store = await open()
  expect(store.getState().S.active).toMatchObject(workout)
  expect(store.getState().S.workouts).toEqual([])
  expect(store.getState().S.deleted.workouts[workout.id]).toBeGreaterThan(retiredAt)
})

it.each([0, null])('recovers an intentional legacy edit with ID %s without replacing its saved history', async id => {
  let store = await open()
  const { id: _, ...legacy } = complete
  const finished = id == null ? legacy : { ...legacy, id }
  const editingWorkoutId = id ?? `${legacy.d}|${legacy.start}`
  store.getState().update(S => { S.workouts = [structuredClone(finished)] })
  const retiredAt = Date.now() - 10
  snapshots.set(profileKey(), { stamp: retiredAt, active: null, workouts: [], retiredIds: [String(editingWorkoutId)],
    retiredAt: { [editingWorkoutId]: retiredAt } })
  store = await open()
  full = true
  online = false
  store.getState().update(S => { S.active = { ...structuredClone(finished), editingWorkoutId } })
  await status(store, 'recovery')
  store = await open()
  expect(store.getState().S.active).toMatchObject({ editingWorkoutId, editingStartedAt: expect.any(Number) })
  if (id == null) expect(store.getState().S.active).not.toHaveProperty('id')
  expect(store.getState().S.workouts).toMatchObject([finished])
})

it('recovers the real editor save of a legacy workout as one history entry', async () => {
  let store = await open()
  const { id, ...legacy } = complete
  store.getState().update(S => { S.workouts = [structuredClone(legacy)] })
  const { editCompletedSession } = await import('../lib/session-edit.js')
  store.getState().update(S => { editCompletedSession(S, S.workouts[0]) })
  expect(store.getState().S.active).not.toHaveProperty('id')
  full = true
  online = false
  store.getState().update(S => { S.active.entries[0].sets[0].w = 67.5 })
  await status(store, 'recovery')
  const updated = store.getState().saveHistoryEdit()
  await status(store, 'recovery')
  expect(updated.id).toBe(`${legacy.d}|${legacy.start}`)
  expect(snapshots.get(profileKey()).workouts).toMatchObject([updated])

  store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().S.workouts).toHaveLength(1)
  const [workout] = store.getState().S.workouts
  expect(workout).toMatchObject({ ...updated, _ts: updated._ts })
  expect(workout.entries[0].sets[0].w).toBe(67.5)
})

it('recovers a changed completed legacy record without inventing an ID or losing its stamp', async () => {
  let store = await open()
  const { id, ...legacy } = complete
  store.getState().update(S => { S.workouts = [structuredClone(legacy)] })
  const { stampWorkout } = await import('../lib/sync-merge.js')
  full = true
  online = false
  store.getState().update(S => {
    const [record] = S.workouts
    record.note = 'Nova anotação do treino legado'
    stampWorkout(record)
  })
  const updated = store.getState().S.workouts[0]
  await status(store, 'recovery')
  expect(snapshots.get(profileKey()).workouts).toEqual([updated])
  expect(updated).not.toHaveProperty('id')

  store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().S.workouts).toEqual([updated])
  expect(store.getState().S.workouts[0]).not.toHaveProperty('id')
})

it('marks an unidentifiable legacy completion as unsafe', async () => {
  const store = await open()
  const { id, ...legacy } = complete
  full = true
  online = false
  store.getState().update(S => { S.workouts = [{ ...legacy, d: '' }] })
  expect(store.getState().sync).toMatchObject({ localWorkoutSave: 'unsafe', localWorkoutSaveHasOtherChanges: true })
  expect(h.write).not.toHaveBeenCalled()
})

it('tries to preserve a workout while saving and hides its late acknowledgement after a 401', async () => {
  const store = await open()
  let completeSave
  h.write.mockImplementationOnce(() => new Promise(resolve => { completeSave = resolve }))
  full = true
  store.getState().update(S => { S.active = structuredClone(workout) })
  expect(store.getState().sync.localWorkoutSave).toBe('saving')

  h.api.mockRejectedValueOnce(authError)
  await store.getState().pushState()
  expect(store.getState().sync.auth).toBe(true)
  completeSave(true)
  await Promise.resolve()
  expect(store.getState().sync.localWorkoutSave).toBeUndefined()
})

it('does not read a recovery copy from the same user on a different server', async () => {
  const key = scopeKey({ uid: account.id, server: 'https://another-server.example' })
  snapshots.set(key, { stamp: Date.now(), active: workout, workouts: [], retiredIds: [] })
  const store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(h.read).toHaveBeenCalledWith(expect.objectContaining({ uid: account.id, server: server() }))
  expect(snapshots.has(key)).toBe(true)
})

it('clears only up to a primary save that landed before a newer failure', async () => {
  const store = await open()
  online = false
  full = true
  store.getState().update(S => { S.active = structuredClone(workout) })
  await status(store, 'recovery')
  const first = snapshots.get(profileKey())
  let finishClear
  h.clear.mockImplementationOnce(async (scope, stamp) => {
    await new Promise(resolve => { finishClear = resolve })
    const key = scopeKey(scope)
    if (snapshots.get(key)?.stamp <= stamp) snapshots.delete(key)
    return true
  })

  full = false
  await store.getState().syncNow()
  expect(h.clear).toHaveBeenCalledWith(expect.objectContaining({ uid: account.id }), first.stamp)
  full = true
  store.getState().update(S => { S.active.entries[0].sets[0].w = 65 })
  await status(store, 'recovery')
  const next = snapshots.get(profileKey())
  expect(next.stamp).toBeGreaterThan(first.stamp)
  finishClear()
  await Promise.resolve()
  expect(snapshots.get(profileKey())).toEqual(next)
})

it('does not apply a delayed copy across a browser owner change', async () => {
  const store = await newTab()
  let release
  h.read.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const boot = store.getState().boot()
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  who = trainee
  localStorage.setItem('gym_owner', trainee.id)
  window.dispatchEvent(new StorageEvent('storage', { key: 'gym_owner', newValue: trainee.id }))
  store.getState().setUser(trainee, { refresh: false })
  release({ stamp: Date.now(), active: workout, workouts: [complete], retiredIds: [] })
  await boot
  expect(store.getState().user?.id).toBe(trainee.id)
  expect(store.getState().S.workouts).toEqual([])
  expect(store.getState().S.active).toBeNull()
  expect(store.getState().sync.localWorkoutSave).toBeUndefined()
})

it.each(['revoked', 'held'])('does not read the offline copy while sign-in is %s', async mode => {
  snapshots.set(profileKey(), { stamp: Date.now(), active: workout, workouts: [], retiredIds: [] })
  if (mode === 'revoked') who = null
  else localStorage.setItem('gym_adopt', JSON.stringify({ uid: account.id, rejoined: true }))
  const store = await open()
  expect(store.getState().S.active).toBeNull()
  expect(h.read).not.toHaveBeenCalled()
})
