import { describe, expect, it } from 'vitest'
import { STARTER_PLANS } from '../../../api/coach/core/starter-plans.js'
import { allExercises, byEquipment, canonicalExId, CATALOGUE, EXIDX, searchExercises } from './exercises.js'
import { currentAppAccess, pickableExerciseById, pickableExercises } from './plan-exercise-access.js'

const free = { tier: 'free', exerciseCatalog: 'basic' }
const essential = { tier: 'essential', exerciseCatalog: 'full' }
const own = { id: 'own_exercise', n: 'My own squat', custom: true }

describe('app access for the current account', () => {
  it('prefers the verified account settings and ignores access from another account', () => {
    const live = { ...free, userId: 'owner' }
    const cache = { ...essential, userId: 'owner', expiresAt: Date.now() + 60_000 }
    const config = { appAccess: live }
    expect(currentAppAccess({ user: { id: 'owner' }, config, storedAppAccess: cache })).toBe(live)
    expect(currentAppAccess({ user: { id: 'another' }, config, storedAppAccess: cache })).toBeNull()
    expect(currentAppAccess({ user: null, config, storedAppAccess: cache })).toBeNull()
    expect(currentAppAccess({ user: { id: 'owner' }, storedAppAccess: cache })).toBe(cache)
  })

  it('projects expired cached access to Grátis with a stable selector reference', () => {
    const expired = { ...essential, userId: 'owner', expiresAt: Date.now() - 1 }
    const store = { user: { id: 'owner' }, storedAppAccess: expired }
    const result = currentAppAccess(store)
    expect(result).toMatchObject({ userId: 'owner', tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30 })
    expect(currentAppAccess(store)).toBe(result)
    expect(expired.tier).toBe('essential')
  })
})

describe('exercise selection by BudBoost plan', () => {
  it('offers 50 catalogue exercises in catalogue order with unchanged metadata', () => {
    const options = pickableExercises({ customEx: [own] }, free)
    expect(options).toHaveLength(50)
    const ids = new Set(options.map(exercise => exercise.id))
    expect(ids.size).toBe(50)
    expect(options).toEqual(CATALOGUE.filter(exercise => ids.has(exercise.id)))
    expect(options.find(exercise => exercise.id === '0025')).toBe(EXIDX['0025'])
    expect(options).not.toContain(own)
  })

  it('covers the current starter plans and has options for common cardio equipment', () => {
    const ids = new Set(pickableExercises({}, free).map(exercise => exercise.id))
    const starterIds = Object.values(STARTER_PLANS).flatMap(({ routines }) =>
      routines.flatMap(([, , , entries]) => entries.map(([id]) => id)))
    expect([...ids]).toEqual(expect.arrayContaining(starterIds))
    expect([...ids]).toEqual(expect.arrayContaining(['2258', '2259', '2193', '2192', '1161']))
  })

  it('keeps the treadmill walk and its alias available on Grátis', () => {
    expect(byEquipment(pickableExercises({}, free), ['treadmill']).list.map(e => e.id)).toEqual(['2259'])
    expect(pickableExerciseById({}, free, '2260')).toBe(EXIDX['2259'])
    expect(byEquipment(pickableExercises({}, essential), ['treadmill']).list.map(e => e.id))
      .toEqual(['2197', '9608', '3666', '2259'])
  })

  it('keeps existing search and resolves a legacy alias to the same allowed exercise', () => {
    const bench = EXIDX['0025']
    const options = pickableExercises({}, free)
    expect(searchExercises(options, 'barbell bench press')).toContain(bench)
    expect(canonicalExId('0787')).toBe('1197')
    expect(pickableExerciseById({}, free, '0787')).toBe(pickableExerciseById({}, free, '1197'))
    expect(pickableExerciseById({}, free, '0787')).toBe(EXIDX['1197'])
  })

  it('does not pick a hidden, out-of-plan, unknown or imported custom exercise under Grátis', () => {
    const shadow = { id: '0025', custom: true, n: 'Imported exercise with an occupied ID' }
    const state = { customEx: [shadow, own], exMerged: { '0463': { into: '0715' } } }
    const options = pickableExercises(state, free)
    expect(options).not.toContain(shadow)
    expect(pickableExerciseById(state, free, own.id)).toBeNull()
    expect(pickableExerciseById(state, free, '0463')).toBeNull()
    expect(pickableExerciseById(state, free, '5965')).toBeNull()
    expect(pickableExerciseById(state, free, '2254')).toBeNull()
    expect(pickableExerciseById(state, free, undefined)).toBeNull()
    expect(pickableExerciseById(state, free, '__proto__')).toBeNull()
    expect(pickableExerciseById(state, free, '0025')).toBe(EXIDX['0025'])
    expect(EXIDX['0463']).toBeDefined()
  })

  it.each([essential, undefined, null])('preserves existing full selection for %j', access => {
    const state = { customEx: [own] }
    expect(pickableExercises(state, access)).toEqual(allExercises(state))
    expect(pickableExerciseById(state, access, own.id)).toBe(own)
    expect(pickableExerciseById(state, access, '5965')).toBe(EXIDX['5965'])
    expect(pickableExerciseById(state, access, '2254')).toBe(EXIDX['0289'])
  })
})
