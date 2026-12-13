import { describe, expect, it } from 'vitest'
import { changedRecoveryWorkouts, createSyncRecovery, earlierServerCopy, recoveryRequestBody } from './sync-recovery.js'

const A = { uid: 'ana', server: 'https://gym.example/first' }
const B = { uid: 'ana', server: 'https://gym.example/second' }
const state = ids => ({ workouts: ids.map(id => ({ id, d: '2026-12-12' })) })
function store() {
  const files = new Map()
  return () => ({ getItem: key => files.get(key) ?? null, setItem: (key, value) => files.set(key, value), removeItem: key => files.delete(key) })
}

describe('workout recovery hints', () => {
  it('keeps one cause per current workout and terminates the payload at 4096 distinct IDs', () => {
    const recovery = createSyncRecovery(store())
    const older = Array.from({ length: 4100 }, (_, i) => `workout-${i}`)
    recovery.mark(A, 'offline', [...older, 7, 'another', 'control\n', null])
    recovery.mark(A, 'serverCopy', ['7'])
    recovery.mark(A, 'backup', ['another', '7'])
    const payload = recovery.capture(A, state([...older, '7', 'another'])).recovery
    expect(payload.backup).toEqual(['7', 'another'])
    expect(payload.serverCopy).toBeUndefined()
    expect(payload.offline).toHaveLength(4094)
    expect(new Set(Object.values(payload).flat()).size).toBe(4096)
  })

  it('uses the durable scope on reload and preserves marks written by another copy after capture', () => {
    const storage = store()
    const first = createSyncRecovery(storage)
    first.edit(A, ['pending'])
    first.disconnected(A, null)
    first.edit(A, ['later'])
    const second = createSyncRecovery(storage)
    expect(second.capture(B, state(['pending', 'later']))).toBe(null)
    expect(second.capture({ ...A, uid: 'caio' }, state(['pending', 'later']))).toBe(null)
    const attempt = second.capture(A, state(['pending', 'later']))
    expect(attempt.recovery.offline).toEqual(['later', 'pending'])
    first.edit(A, ['pending'])
    second.acknowledge(A, attempt)
    expect(second.capture(A, state(['pending', 'later'])).recovery).toEqual({ offline: ['pending'] })
  })

  it('compares workout content without edit stamps, object key order or synthetic IDs', () => {
    const previous = { workouts: [{ id: 'real', sets: [{ reps: 8, load: 60, _ts: 1 }] }] }
    const next = { workouts: [{ id: 'real', sets: [{ load: 60, _ts: 2, reps: 8 }] }, { d: '2026-12-12', start: 5 }, { id: 42 }] }
    expect(changedRecoveryWorkouts(next, previous)).toEqual([42])
    next.workouts[0].sets[0].reps = 9
    expect(changedRecoveryWorkouts(next, previous)).toEqual(['real', 42])
  })

  it('finds explicit rewind evidence without treating a newer fork as a restored copy', () => {
    const base = { rev: 3, wid: 'ours' }
    expect(earlierServerCopy(base, { _wid: 'same-revision-fork' }, 3)).toBe(true)
    expect(earlierServerCopy(base, { _wid: 'newer-fork' }, 4)).toBe(false)
    expect(earlierServerCopy(base, {}, 2)).toBe(true)
    expect(earlierServerCopy(base, null, 0)).toBe(true)
    expect(earlierServerCopy({ rev: 0 }, null, 0)).toBe(false)
  })

  it('omits metadata when it pushes the UTF-8 JSON past the usual 5 MiB limit', () => {
    const max = 5 * 1024 * 1024
    const recovery = { backup: ['recovered-trabalho-de-pernas'] }
    expect(JSON.parse(recoveryRequestBody({ state: { workouts: [] } }, recovery)).recovery).toEqual(recovery)
    const body = { state: { note: 'é'.repeat((max - 28) / 2) } }
    const original = JSON.stringify(body)
    expect(new TextEncoder().encode(original).byteLength).toBeLessThanOrEqual(max)
    expect(new TextEncoder().encode(JSON.stringify({ ...body, recovery })).byteLength).toBeGreaterThan(max)
    expect(recoveryRequestBody(body, recovery).length).toBe(original.length)
  })
})
