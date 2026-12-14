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
    expect(result.omitted).toEqual([{ index: 1, id: '0289', reason: 'time', selectedId: '0289', alternatives: [
      { id: '0289', swap: null }, { id: '0662', swap: 'reviewed' },
    ] }])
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

  it('uses the plan catalogue for new alternatives and keeps an exercise already in the routine', () => {
    const original = routine([lift('0025', { subs: ['0289'] })])
    const S = state({ routines: [original] })
    const options = { minutes: 30, profile: profile('dumbbell', 'bench') }
    const free = { exerciseCatalog: 'basic' }
    const essential = { exerciseCatalog: 'full' }
    const paid = adaptWorkout(S, original, { ...options, appAccess: essential })
    expect(paid.rows[0]).toMatchObject({ cfg: { id: '0289' }, alternatives: [
      { id: '0289', swap: 'backup' }, { id: '0662', swap: 'reviewed' },
    ] })
    const downgraded = adaptWorkout(S, original, { ...options, appAccess: free, choices: { 0: '0289' } })
    expect(downgraded.rows[0]).toMatchObject({ cfg: { id: '0662' }, alternatives: [{ id: '0662', swap: 'reviewed' }] })

    const existing = routine([lift('0289')])
    expect(adaptWorkout(S, existing, { ...options, appAccess: free }).rows[0]).toMatchObject({ cfg: { id: '0289' }, swap: null })
  })

  it('offers compatible variation for a usable original and infers only its known routine equipment', () => {
    const original = routine([lift('0025', { subs: ['0289', '2197'] })])
    const defaults = adaptWorkout(state(), original, { minutes: 25 })
    expect(defaults.rows[0]).toMatchObject({ cfg: { id: '0025' }, alternatives: [
      { id: '0025', swap: null }, { id: '0662', swap: 'reviewed' },
    ] })
    const options = { minutes: 25, profile: profile('barbell', 'bench', 'dumbbell') }
    expect(adaptWorkout(state(), original, options).rows[0]).toMatchObject({ cfg: { id: '0025' }, alternatives: [
      { id: '0025', swap: null }, { id: '0289', swap: 'backup' }, { id: '0662', swap: 'reviewed' },
    ] })
    expect(adaptWorkout(state(), original, { ...options, choices: { 0: '0662' } }).rows[0].cfg.id).toBe('0662')
    const unavailable = adaptWorkout(state(), original, { ...options, profile: profile(), choices: { 0: '0289' } })
    expect(unavailable.rows[0]).toMatchObject({ cfg: { id: '0662' }, alternatives: [{ id: '0662', swap: 'reviewed' }] })
  })

  it('infers known machine kinds and treats a treadmill and a bike as different equipment', () => {
    const chest = lift('0577', { subs: ['0586', '0576'] })
    const run = { id: '2197', mode: 'cardio', sets: 1, min: 10, subs: ['2193', '2258'] }
    const { rows } = adaptWorkout(state(), routine([chest, run]), { minutes: 40 })
    expect(rows[0].alternatives).toEqual([{ id: '0577', swap: null }, { id: '0576', swap: 'backup' }, { id: '0662', swap: 'reviewed' }])
    expect(rows[1].alternatives).toEqual([{ id: '2197', swap: null }, { id: '2258', swap: 'backup' }])
  })

  it('reserves later explicit choices before auto-picking, resolving explicit collisions in routine order', () => {
    const original = routine([
      lift('0025', { subs: ['0289', '0662'] }), lift('0748', { subs: ['0289', '0662'] }),
    ])
    const options = { minutes: 30, profile: profile('dumbbell', 'bench') }
    const automatic = adaptWorkout(state(), original, options)
    expect(automatic.rows.map(item => item.cfg.id)).toEqual(['0289', '0662'])
    const explicit = adaptWorkout(state(), original, { ...options, choices: { 1: '0289' } })
    expect(explicit.rows.map(item => item.cfg.id)).toEqual(['0662', '0289'])
    expect(explicit.rows[0].alternatives).toEqual([{ id: '0662', swap: 'backup' }])
    const clash = adaptWorkout(state(), original, { ...options, choices: { 0: '2254', 1: '0289' } })
    expect(clash.rows.map(item => item.cfg.id)).toEqual(['0289', '0662'])
  })

  it('uses canonical reservations, keeps duplicate originals, and applies the selected legacy backup configuration', () => {
    const original = routine([lift('2440', {
      subs: ['2254', '0289', '2881'], subCfg: { 2254: lift('2254', { sets: 2, reps: 8, weight: 15, restSec: 60 }) },
    })])
    const options = { minutes: 25, profile: profile('dumbbell', 'bench'), choices: { 0: '2254' } }
    const picked = adaptWorkout(state(), original, options)
    expect(picked.rows[0]).toMatchObject({ cfg: { id: '0289', sets: 2, reps: 8, weight: 15, restSec: 60 }, alternatives: [
      { id: '0289', swap: 'backup' }, { id: '0662', swap: 'backup' },
    ] })
    const duplicates = routine([...original.ex, lift('2254'), lift('0289')])
    const blocked = adaptWorkout(state(), duplicates, options)
    expect(blocked.rows.map(item => item.cfg.id)).toEqual(['0662', '2254', '0289'])
    expect(blocked.rows[0].alternatives).toEqual([{ id: '0662', swap: 'backup' }])
  })

  it('can reclaim a time-omitted exercise with a shorter choice and recalculates its sets and rest', () => {
    const original = routine([
      lift('0025', { sets: 1 }),
      lift('0289', { sets: 1, warmupSets: 2, subs: ['0662'], subCfg: { '0662': lift('0662', { sets: 1, weight: 0, restSec: 60 }) } }),
    ])
    const initial = adaptWorkout(state(), original, { minutes: 5 })
    expect(initial.rows.map(item => item.cfg.id)).toEqual(['0025'])
    expect(initial.omitted).toEqual([{ index: 1, id: '0289', reason: 'time', selectedId: '0289', alternatives: [
      { id: '0289', swap: null }, { id: '0662', swap: 'backup' },
    ] }])
    const revised = adaptWorkout(state(), original, { minutes: 5, choices: { 1: '0662' } })
    expect(revised.rows.map(item => item.cfg.id)).toEqual(['0025', '0662'])
    expect(revised.rows[1].cfg).toMatchObject({ sets: 1, restSec: 60 })
    expect(revised.rows[1].entry.sets).toHaveLength(1)
    expect(revised.seconds).toBeLessThanOrEqual(300)
    expect(revised.omitted).toEqual([])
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
    const run = routine([original.ex[0]])
    const adaptUnder = selected => adaptWorkout(state(), run, { minutes: 30, profile: selected }).rows.map(item => item.cfg.id)
    expect(adaptUnder({ ...profile(), accV: 3, kit: ['Esteira'] })).toEqual(['2197'])
    expect(adaptUnder({ ...profile(), kit: ['Esteira'] })).toEqual([])
    expect(adaptUnder({ ...profile('leverage machine'), machines: ['cardio'] })).toEqual([])
    expect(adaptUnder(profile('treadmill'))).toEqual(['2197'])
  })

  it('retains a saved treadmill alias and respects the plan catalogue when choosing a treadmill alternative', () => {
    const free = { exerciseCatalog: 'basic' }
    const options = { minutes: 30, profile: profile('treadmill'), appAccess: free }
    const old = routine([{ id: '2260', mode: 'cardio', sets: 1, min: 12 }])
    expect(adaptWorkout(state(), old, options).rows[0]).toMatchObject({ cfg: { id: '2260' }, swap: null })
    expect(adaptWorkout(state(), old, { ...options, profile: profile() }).omitted).toEqual([
      { index: 0, id: '2260', reason: 'equipment' },
    ])

    const walk = routine([{ id: '2258', mode: 'cardio', sets: 1, min: 12, subs: ['2197', '2260'] }])
    expect(adaptWorkout(state(), walk, { ...options, choices: { 0: '2260' } }).rows[0]).toMatchObject({
      cfg: { id: '2259' }, alternatives: [{ id: '2258', swap: null }, { id: '2259', swap: 'backup' }],
    })
    expect(adaptWorkout(state(), walk, { ...options, appAccess: { exerciseCatalog: 'full' }, choices: { 0: '2197' } })
      .rows[0]).toMatchObject({ cfg: { id: '2197' }, swap: 'backup' })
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
