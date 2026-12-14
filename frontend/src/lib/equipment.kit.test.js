// Your own kit (#323): tags on a gym profile and on your own exercises, used by the filter and the
// session builder.
import { describe, expect, it } from 'vitest'
import { hasLegacyTreadmill } from '../../../api/coach/core/equipment-preferences.js'
import { exAvailable, kitAvailable, cleanKit, knownKit, ACC_V, ALL_EQUIPMENT, profileEquipment } from './equipment.js'
import { EXIDX, byEquipment } from './exercises.js'

const profile = (kit) => ({ id: 'g1', name: 'Garage', equipment: ['body weight'], accV: 3, kit })
const S = (kit) => ({ equipFilterOn: true, activeEquipId: 'g1', equipProfiles: [profile(kit)] })
const sandbag = { id: 'c1', n: 'sandbag carry', eq: 'body weight', custom: true, kit: ['Sandbag'] }

describe('own kit', () => {
  it('shows an exercise that needs it only where the gym has it, matching without case', () => {
    expect(exAvailable(S(['sandbag ']), sandbag)).toBe(true)
    expect(exAvailable(S(['Rings']), sandbag)).toBe(false)
    expect(exAvailable(S(undefined), sandbag)).toBe(false)
    // No profile filtering: everything shows.
    expect(exAvailable({}, sandbag)).toBe(true)
    expect(kitAvailable({}, { n: 'x' })).toBe(true)
  })
  it('cleans names and lists what is in use', () => {
    expect(cleanKit([' Sandbag ', 'sandbag', '', 'Rings', 7])).toEqual(['Sandbag', 'Rings', '7'])
    expect(knownKit({ equipProfiles: [profile(['Rings'])], customEx: [sandbag] })).toEqual(['Rings', 'Sandbag'])
  })
})

describe('treadmill equipment', () => {
  const treadmills = ['2197', '9608', '3666', '2259']
  const withProfile = selected => ({ ...S([]), equipProfiles: [selected] })
  const available = selected => [...treadmills, '2258', '2193'].filter(id => exAvailable(withProfile(selected), EXIDX[id]))

  it('uses the same equipment in the catalogue filter and the gym checklist', () => {
    const exercises = [...treadmills, '2258', '2193'].map(id => EXIDX[id])
    expect(ALL_EQUIPMENT).toContain('treadmill')
    expect(byEquipment(exercises, ['treadmill']).list.map(ex => ex.id)).toEqual(treadmills)
    expect(byEquipment(exercises, ['stationary bike']).list.map(ex => ex.id)).toEqual(['2193'])
    expect(available({ ...profile([]), equipment: ['stationary bike'] })).toEqual(['2258', '2193'])
    expect(available({ ...profile([]), equipment: ['leverage machine'], machines: ['cardio'] })).toEqual(['2258'])
    expect(available(profile([]))).toEqual(['2258'])
    expect(available({ ...profile([]), accV: ACC_V, equipment: ['treadmill'] })).toEqual([...treadmills, '2258'])
  })

  it('reads exact legacy kit names until the profile is saved with the explicit equipment choice', () => {
    const old = profile(['  eStEiRa  ', 'Rings'])
    const original = structuredClone(old)
    expect(hasLegacyTreadmill({ kit: ['  TREADMILL '] })).toBe(true)
    expect(hasLegacyTreadmill(profile(['mini esteira', 'tread mill']))).toBe(false)
    expect(hasLegacyTreadmill(old)).toBe(true)
    expect(profileEquipment(old)).toContain('treadmill')
    expect(available(old)).toEqual([...treadmills, '2258'])
    expect(old).toEqual(original)

    const unchecked = { ...old, accV: ACC_V }
    expect(hasLegacyTreadmill(unchecked)).toBe(false)
    expect(available(unchecked)).toEqual(['2258'])
    expect(exAvailable(withProfile(unchecked), { ...sandbag, kit: ['Esteira'] })).toBe(true)
    expect(knownKit(withProfile(unchecked))).toEqual(['eStEiRa', 'Rings'])
  })
})
