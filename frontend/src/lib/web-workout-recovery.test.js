import { describe, expect, it } from 'vitest'
import { createWebWorkoutRecovery } from './web-workout-recovery.js'

// Model the IndexedDB boundary: requests run in serialized transactions, writes are cloned,
// and a successful put is visible to the next transaction only after commit.
function indexedFixture() {
  const rows = new Map()
  let pending = Promise.resolve()
  const fixture = { rows, refuseWrites: false, beforeCommit: null }
  const db = {
    close() {},
    transaction(_store, mode) {
      let key, request, put, aborted = false
      const tx = {
        abort() { aborted = true },
        objectStore() {
          return {
            get(input) { key = input; request = {}; return request },
            put(row) { put = structuredClone(row) },
          }
        },
      }
      pending = pending.then(async () => {
        request.result = structuredClone(rows.get(key))
        request.onsuccess()
        if (mode === 'readwrite' && put) await fixture.beforeCommit?.()
        if (aborted || (put && fixture.refuseWrites)) {
          if (fixture.refuseWrites) tx.error = new DOMException('Storage limit', 'QuotaExceededError')
          tx.onabort()
        } else {
          if (put) rows.set(key, put)
          tx.oncomplete()
        }
      })
      return tx
    },
  }
  fixture.idb = { open() {
    const request = { result: db }
    queueMicrotask(() => request.onsuccess())
    return request
  } }
  return fixture
}

const scope = { uid: 'member-a', server: 'https://gym.example.test' }
const session = (id, weight = 60) => ({ id, entries: [{ id: '0025', sets: [{ w: weight, done: true }] }] })
const complete = (id, weight) => ({ ...session(id, weight), end: 10 })
const copy = (stamp, active = null, workouts = [], retiredIds = []) => ({ stamp, active, workouts, retiredIds })

describe('browser emergency workout storage', () => {
  it('scopes recovery to both the account and server and stores only the workout fields', async () => {
    const fixture = indexedFixture()
    const db = createWebWorkoutRecovery({ idb: fixture.idb })
    const snapshot = { ...copy(10, session('active')), unit: 'kg', unrelatedNotes: 'do not retain' }
    expect(await db.read(scope)).toBeNull()
    expect(await db.write({ ...scope, uid: '' }, snapshot)).toBe(false)
    expect(await db.clear({ ...scope, server: null })).toBe(false)
    expect(await db.write(scope, snapshot)).toBe(true)
    snapshot.active.entries[0].sets[0].w = 1
    const reopened = createWebWorkoutRecovery({ idb: fixture.idb })
    expect(await reopened.read({ ...scope, uid: 'member-b' })).toBeNull()
    expect(await reopened.read({ ...scope, server: 'https://another.example.test' })).toBeNull()
    expect(await reopened.read(scope)).toEqual({ ...copy(10, session('active')), unit: 'kg' })
    expect(JSON.stringify([...fixture.rows.values()])).not.toContain('do not retain')
  })

  it('acknowledges only committed writes, propagates quota errors, and preserves the previous copy', async () => {
    const fixture = indexedFixture()
    const db = createWebWorkoutRecovery({ idb: fixture.idb })
    await db.write(scope, copy(10, session('active')))

    const started = Promise.withResolvers()
    const paused = Promise.withResolvers()
    fixture.beforeCommit = () => { started.resolve(); return paused.promise }
    let settled = false
    const failed = db.write(scope, copy(11, session('active', 65))).finally(() => { settled = true })
    await started.promise
    expect(settled).toBe(false)
    fixture.refuseWrites = true
    paused.resolve()
    await expect(failed).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(await db.read(scope)).toEqual(copy(10, session('active')))
    await expect(db.clear(scope, 10)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    fixture.refuseWrites = false
    fixture.beforeCommit = null
    expect(await db.write(scope, copy(12, session('active', 70)))).toBe(true)
    expect(await db.read(scope)).toEqual(copy(12, session('active', 70)))
  })

  it('merges distinct completed workouts from two tabs and never clears an unseen or newer copy', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    const a = complete('written-first')
    const b = complete('written-second')
    await Promise.all([first.read(scope), second.read(scope)])
    expect(await Promise.all([first.write(scope, copy(12, null, [a])), second.write(scope, copy(11, null, [b]))])).toEqual([true, true])
    expect(await first.clear(scope, 12)).toBe(false)
    expect(await second.clear(scope, 12)).toBe(false)
    const retiredAt = { [a.id]: 12, [b.id]: 11 }
    expect(await first.read(scope)).toEqual({ ...copy(12, null, [a, b], [a.id, b.id]), retiredAt })
    expect(await first.clear(scope, 11)).toBe(false)
    expect(await first.clear(scope, 12)).toBe(true)
    expect(await second.read(scope)).toEqual({ ...copy(12, null, [], [a.id, b.id]), retiredAt })
    expect(await second.write(scope, copy(13, session(a.id)))).toBe(false)
    expect(await second.write(scope, copy(13, null, [a]))).toBe(false)
  })

  it('returns success for equivalent retries but rejects replaced entries and simultaneous conflicting drafts', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    const original = copy(20, session('active'))
    expect(await first.write(scope, original)).toBe(true)
    const reordered = { entries: original.active.entries, id: original.active.id }
    expect(await second.write(scope, copy(20, reordered))).toBe(true)
    expect(await first.write(scope, copy(20, session('other')))).toBe(false)
    expect(await second.write(scope, copy(19, session('active', 65)))).toBe(false)
    expect(await first.read(scope)).toEqual(original)
  })

  it('remembers a finite cutoff and retirement across reloads without blocking a new workout', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    expect(await first.write(scope, copy(10, session('discarded')))).toBe(true)
    expect(await first.write(scope, copy(11, session('new'), [], ['discarded']))).toBe(true)
    expect(await first.clear(scope, 11)).toBe(true)
    expect(await second.read(scope)).toEqual({ ...copy(11, null, [], ['discarded']), retiredAt: { discarded: 11 } })
    expect(await second.write(scope, copy(10, session('old')))).toBe(false)
    expect(await second.write(scope, copy(14, session('discarded')))).toBe(false)
    expect(await second.write(scope, copy(15, session('new')))).toBe(true)
    expect((await first.read(scope)).active).toEqual(session('new'))
  })

  it('keeps a completed workout deleted across tabs and preserves a confirmed Undo', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    const removed = { ...complete('removed'), _ts: 40 }
    const other = { ...complete('other'), _ts: 40 }
    await Promise.all([first.read(scope), second.read(scope)])
    expect(await first.write(scope, copy(41, null, [removed, other]))).toBe(true)
    expect(await second.write(scope, { ...copy(42), workoutDeletions: { removed: 42 } })).toBe(true)
    expect(await second.clear(scope, 42)).toBe(false)
    expect(await first.write(scope, copy(43, null, [removed]))).toBe(false)
    expect(await first.read(scope)).toMatchObject({ workouts: [other], workoutDeletions: { removed: 42 } })

    expect(await first.clear(scope, 43)).toBe(true)
    expect(await second.write(scope, copy(44, null, [removed]))).toBe(false)
    expect(await second.write(scope, { ...copy(45, null, [removed]), workoutDeletions: { removed: -45 } })).toBe(true)
    expect(await first.read(scope)).toMatchObject({ workouts: [removed], workoutDeletions: { removed: -45 } })
  })

  it('accepts legacy numeric IDs and only reopens a retired workout through a newer explicit action', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    expect(await first.write(scope, copy(10, session(42)))).toBe(true)
    expect(await second.write(scope, copy(10, session('42')))).toBe(true)
    expect((await first.read(scope)).active.id).toBe(42)
    expect(await first.write(scope, copy(11, null, [complete(42)], [42]))).toBe(true)
    expect(await second.write(scope, copy(12, session('42')))).toBe(false)
    expect(await second.write(scope, copy(13, { ...session('42'), reopenedAt: 11 }))).toBe(false)
    expect(await first.write(scope, { ...copy(14, { ...session(42), reopenedAt: 12 }, [], ['42']), retiredAt: { 42: 11 } })).toBe(true)
    const reopened = await first.read(scope)
    expect(reopened.workouts).toEqual([])
    expect(reopened.active).toMatchObject({ id: 42, reopenedAt: 12 })
    expect(reopened.retiredAt).toEqual({ 42: 11 })
    expect(await first.write(scope, { ...copy(17, null, [complete(42, 75)], [42]), retiredAt: { 42: 17 } })).toBe(true)
    expect(await second.write(scope, copy(18, { ...session('42'), reopenedAt: 12 }))).toBe(false)
    expect((await second.read(scope)).workouts).toEqual([complete(42, 75)])
    expect(await first.write(scope, { ...copy(19, { ...session(42), editingWorkoutId: 42, editingStartedAt: 19 }, [complete(42, 75)], [42]),
      retiredAt: { 42: 17 } })).toBe(true)
    const editing = await first.read(scope)
    expect(editing.active).toMatchObject({ id: 42, editingWorkoutId: 42, editingStartedAt: 19 })
    expect(editing.workouts).toEqual([complete(42, 75)])
  })

  it('keeps an editor draft keyed by its existing legacy reference without assigning a workout ID', async () => {
    const fixture = indexedFixture()
    const first = createWebWorkoutRecovery({ idb: fixture.idb })
    const second = createWebWorkoutRecovery({ idb: fixture.idb })
    const legacyKey = '2026-12-13|42'
    const { id, ...legacyDraft } = session()
    const active = { ...legacyDraft, editingWorkoutId: legacyKey, editingStartedAt: 12 }

    expect(await first.write(scope, copy(11, null, [], [legacyKey]))).toBe(true)
    expect(await first.write(scope, copy(13, active))).toBe(true)
    expect((await second.read(scope)).active).toEqual(active)
    expect(await second.write(scope, copy(14, active))).toBe(true)
    expect(await first.write(scope, { ...copy(15, null, [], [legacyKey]), retiredAt: { [legacyKey]: 15 } })).toBe(true)
    expect(await second.write(scope, copy(16, active))).toBe(false)
    expect((await first.read(scope)).active).toBeNull()
  })

  it('stores and updates a legacy completion by date and start while preserving its original fields', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    const legacy = { d: '2026-12-13', start: 42, end: 100, entries: [], _ts: 10 }
    const edited = { ...legacy, note: 'New weight recorded', _ts: 12 }
    const key = `${legacy.d}|${legacy.start}`

    expect(await first.write(scope, copy(11, null, [legacy]))).toBe(true)
    expect(await second.write(scope, copy(12, null, [edited]))).toBe(true)
    expect(await first.write(scope, copy(13, null, [legacy, { ...edited, id: key }]))).toBe(false)
    expect(await second.write(scope, copy(13, null, [{ ...legacy, start: null }]))).toBe(false)
    const restored = await first.read(scope)
    expect(restored.workouts).toEqual([edited])
    expect(restored.workouts[0]).not.toHaveProperty('id')
    expect(restored.retiredIds).toEqual([key])
  })

  it('clears the session generation without leaving workout data or reviving it in another tab', async () => {
    const { idb, rows } = indexedFixture()
    const original = createWebWorkoutRecovery({ idb })
    const stale = createWebWorkoutRecovery({ idb })
    await original.write(scope, copy(50, session('old'), [complete('finished')]))
    await stale.read(scope)
    const leaving = original.clear(scope)
    const late = original.write(scope, copy(55, session('old', 120)))
    expect(await leaving).toBe(true)
    expect(await late).toBe(false)
    expect(await stale.write(scope, copy(100, session('old', 100)))).toBe(false)
    expect(await stale.clear(scope)).toBe(false)
    expect(JSON.stringify([...rows.values()])).not.toMatch(/old|finished/)
    expect(await original.read(scope)).toBeNull()
    expect(await original.write(scope, copy(4, session('signed-in-again')))).toBe(true)
    expect(await stale.write(scope, copy(200, session('old', 250)))).toBe(false)
    expect((await original.read(scope)).active.id).toBe('signed-in-again')
  })

  it('keeps weights compatible when two tabs have different profile units', async () => {
    const { idb } = indexedFixture()
    const first = createWebWorkoutRecovery({ idb })
    const second = createWebWorkoutRecovery({ idb })
    expect(await first.write(scope, { ...copy(10, null, [complete('kg', 40)]), unit: 'kg' })).toBe(true)
    expect(await second.write(scope, { ...copy(11, session('working', 110), [complete('lb', 110)]), unit: 'lb' })).toBe(true)
    const snapshot = await first.read(scope)
    expect(snapshot.unit).toBe('kg')
    expect(snapshot.active.entries[0].sets[0].w).toBe(50)
    expect(snapshot.workouts.map(item => item.entries[0].sets[0].w)).toEqual([40, 50])
  })

  it('reports absent browser storage without pretending to have committed a copy', async () => {
    const db = createWebWorkoutRecovery({ idb: null })
    expect(await db.read(scope)).toBeNull()
    expect(await db.write(scope, copy(10, session('active')))).toBe(false)
    expect(await db.clear(scope, 10)).toBe(false)
  })
})
