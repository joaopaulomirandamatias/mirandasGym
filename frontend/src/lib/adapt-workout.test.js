import { describe, expect, it } from 'vitest'
import { adaptWorkout } from './adapt-workout.js'
import { ACC_V } from './equipment.js'
import { buildPlannedEntry } from './session-start.js'

const state = (extra = {}) => ({ unit: 'kg', restSec: 90, workouts: [], exWeights: {}, routines: [], ...extra })
const routine = (ex, extra = {}) => ({ id: 'r1', name: 'A', ex, ...extra })
const lift = (id, extra = {}) => ({ id, mode: 'reps', sets: 3, reps: 10, weight: 45, ...extra })
const profile = (...equipment) => ({ accV: ACC_V, equipment })

describe('adaptWorkout', () => {
  it('reduces work sets while keeping movement coverage, warm-ups, load, rest and original order', () => {
    const original = routine([lift('0025', { warmupSets: 1, restSec: 100 }), lift('0293'), lift('3593')])
    const S = state({ routines: [original] })
    const snapshot = structuredClone(S)
    const result = adaptWorkout(S, original, { minutes: 12 })
    expect(result).toEqual(adaptWorkout(S, original, { minutes: 12 }))
    expect(result.status).toBe('ready')
    expect(result.seconds).toBeLessThanOrEqual(12 * 60)
    expect(result.rows.map(item => item.cfg.id)).toEqual(['0025', '0293', '3593'])
    expect(result.rows.some(item => item.cfg.sets < 3)).toBe(true)
    expect(result.rows[0].cfg).toMatchObject({ warmupSets: 1, weight: 45, restSec: 100 })
    expect(result.rows[0].entry).toEqual(buildPlannedEntry(S, result.rows[0].cfg, null, { noProg: true }))
    expect(result.omitted).toEqual([])
    expect(S).toEqual(snapshot)
  })

  it('gives up a repeated movement before dropping a separate part of the routine', () => {
    const original = routine([lift('0025', { sets: 1 }), lift('0289', { sets: 1 }), lift('3593', { sets: 1 })])
    const result = adaptWorkout(state(), original, { minutes: 5 })
    expect(result.rows.map(item => item.cfg.id)).toEqual(['0025', '3593'])
    expect(result.omitted).toEqual([{ index: 1, id: '0289', reason: 'time' }])
  })

  it('uses reviewed matches and leaves unmatched equipment out without copying the old load', () => {
    const original = routine([lift('0025', { weight: 80, warmupSets: 3, restSec: 110 }), lift('0101')])
    const result = adaptWorkout(state(), original, { minutes: 30, profile: profile('dumbbell', 'bench') })
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ swap: 'reviewed', from: '0025', cfg: { id: '0289', weight: 0, restSec: 110 } })
    expect(result.rows[0].cfg.warmupSets).toBeUndefined()
    expect(result.omitted).toEqual([{ index: 1, id: '0101', reason: 'equipment' }])
  })

  it('prioritizes a saved alternative with its own load while keeping a later original slot', () => {
    const original = routine([
      lift('0025', { subs: ['0289', '0662'], subCfg: { '0662': lift('0662', { sets: 2, weight: 0, restSec: 50 }) } }),
      lift('0289')
    ])
    const result = adaptWorkout(state(), original, { minutes: 40, profile: profile('dumbbell', 'bench') })
    expect(result.rows.map(item => item.cfg.id)).toEqual(['0662', '0289'])
    expect(result.rows[0]).toMatchObject({ swap: 'backup', cfg: { sets: 2, weight: 0, restSec: 50 } })
  })

  it('shortens planned cardio without recovering a longer duration from history', () => {
    const id = '3004'
    const S = state({ workouts: [{ d: '2026-12-03', entries: [{ id, target: { mode: 'cardio' }, sets: [{ done: true, min: 40, speed: 5 }] }] }] })
    const original = routine([{ id, mode: 'cardio', sets: 1, min: 30, speed: 5 }])
    const result = adaptWorkout(S, original, { minutes: 15, profile: profile() })
    expect(result.rows[0]).toMatchObject({ cfg: { min: 13, speed: 5 }, initialMinutes: 30, entry: { sets: [{ min: 13, speed: 5 }] } })
    expect(result.seconds).toBe(14.5 * 60)
  })

  it('does not assume that a stationary bike is a treadmill or no equipment supplies a bench', () => {
    const original = routine([{ id: '2197', mode: 'cardio', sets: 1, min: 10 }, lift('0289')])
    const result = adaptWorkout(state(), original, { minutes: 30, profile: profile('stationary bike', 'dumbbell') })
    expect(result.omitted).toContainEqual({ index: 0, id: '2197', reason: 'equipment' })
    expect(result.rows.every(item => item.cfg.id !== '0289')).toBe(true)
    expect(adaptWorkout(state(), original, { minutes: 30, profile: { ...profile(), kit: ['Esteira'] } }).rows.map(item => item.cfg.id)).toContain('2197')
  })

  it('respects supersets, recovery routines and coach-prescribed sessions', () => {
    expect(adaptWorkout(state(), routine([lift('0025', { sg: 'circuit' })]), { minutes: 15 }).status).toBe('protected-routine')
    expect(adaptWorkout(state(), routine([lift('0025')], { excludeFromProgression: true }), { minutes: 15 }).status).toBe('protected-routine')
    const iso = '2026-12-05'
    const S = state({ sessionTargets: { target: { rid: 'r1', d: iso } } })
    expect(adaptWorkout(S, routine([lift('0025')]), { minutes: 15, iso }).status).toBe('protected-routine')
  })

  it('returns an empty result when a safe work block cannot fit', () => {
    const original = routine([{ id: '3004', mode: 'cardio', sets: 1, min: 25 }])
    expect(adaptWorkout(state(), original, { minutes: 0 }).status).toBe('invalid-time')
    expect(adaptWorkout(state(), original, { minutes: 5 })).toMatchObject({
      status: 'empty', rows: [], seconds: 0, omitted: [{ index: 0, id: '3004', reason: 'time' }]
    })
  })
})
