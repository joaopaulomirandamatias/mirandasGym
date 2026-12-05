// @vitest-environment happy-dom
// The old green default migrates to coral. Timestamped user choices stay synced.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./api.js', () => ({ api: vi.fn(), setRemoteAuth: vi.fn() }))
vi.mock('../store/useUI.js', () => ({ useUI: { getState: () => ({ toast: vi.fn() }) } }))

import { DEF, freshState, restartedState, restoredStateFor, useStore } from '../store/useStore.js'
import { ACCENTS, ACCENT_INK, ACCENT_NAMES } from './format.js'
import { NEW_ACCENT, DEFAULT_ACCENT, accentKey, accentValue, accentPair, sanitizeAccent, contrast } from './accent.js'
import { mergeStates } from './sync-merge.js'
import { watchAccent } from './watch-sync.js'
import { garminLook } from './garmin-snapshot.js'

const clone = v => JSON.parse(JSON.stringify(v))
const KEY = 'gym_state_v1'

describe('the brand default', () => {
  it('uses coral by default', () => {
    expect(NEW_ACCENT).toBe('brand')
    expect(DEFAULT_ACCENT).toBe('brand')
    expect(ACCENTS.brand).toBe('#ff6b35')
    expect(ACCENTS.lime).toBe('#30d158')
    expect(DEF.accent).toBe('brand')
  })
  it('the brand coral comes first in the picker, the old one stays as Classic green', () => {
    expect(Object.keys(ACCENTS)[0]).toBe('brand')
    expect(Object.keys(ACCENTS)[1]).toBe('lime')
    expect(ACCENT_NAMES.brand).toBe('openGym green')
    expect(ACCENT_NAMES.lime).toBe('Classic green')
    expect(Object.keys(ACCENT_NAMES)).toEqual(Object.keys(ACCENTS))
    expect(Object.keys(ACCENT_INK)).toEqual(Object.keys(ACCENTS))
  })
})

describe('a fresh install (no data at all)', () => {
  it('freshState and a start over wear the brand coral', () => {
    expect(freshState().accent).toBe('brand')
    expect(accentValue(freshState())).toBe('brand')
    expect(restartedState({ lang: 'de', accent: 'sky' }).accent).toBe('brand')
  })
})

describe('a copy saved on this device before 1.4.5', () => {
  beforeEach(() => { localStorage.clear(); vi.resetModules() })
  afterEach(() => localStorage.clear())
  const boot = async () => (await import('../store/useStore.js')).useStore.getState().S

  it('nothing saved: the brand coral', async () => {
    expect((await boot()).accent).toBe('brand')
  })
  it('saved without an accent (from before accents existed): coral', async () => {
    localStorage.setItem(KEY, JSON.stringify({ unit: 'kg', workouts: [{ id: 'w1' }], routines: [] }))
    const S = await boot()
    expect(S.accent).toBe('brand')
    expect(accentKey(S)).toBe('brand')
  })
  it('saved on the old default ("lime", never picked): coral', async () => {
    localStorage.setItem(KEY, JSON.stringify({ ...clone(DEF), accent: 'lime' }))
    expect((await boot()).accent).toBe('brand')
  })
  it('a picked preset or an own colour stays as it was', async () => {
    localStorage.setItem(KEY, JSON.stringify({ ...clone(DEF), accent: 'sky' }))
    expect((await boot()).accent).toBe('sky')
    vi.resetModules()
    localStorage.setItem(KEY, JSON.stringify({ ...clone(DEF), accent: 'custom', accentCustom: '#FF00AA' }))
    const S = await boot()
    expect(accentValue(S)).toBe('#ff00aa')
  })
  it('an empty saved object (storage that held only {}) is a profile, not a fresh install', async () => {
    localStorage.setItem(KEY, '{}')
    expect((await boot()).accent).toBe('brand')
  })
  it('junk in the accent field draws coral', async () => {
    localStorage.setItem(KEY, JSON.stringify({ accent: '"><x>' }))
    expect((await boot()).accent).toBe('brand')
  })
})

describe('a copy that arrives from elsewhere', () => {
  it('a server pull of a profile with no accent field: coral', () => {
    const S = restoredStateFor(freshState(), { workouts: [{ id: 'w1' }], routines: [] })
    expect(S.accent).toBe('brand')
  })
  it('migrates legacy profiles and keeps a recorded color choice', () => {
    expect(restoredStateFor(freshState(), { accent: 'lime' }).accent).toBe('brand')
    expect(restoredStateFor(freshState(), { accent: 'lime', edited: { accent: 10 } }).accent).toBe('lime')
    expect(restoredStateFor(freshState(), { accent: 'violet' }).accent).toBe('violet')
    expect(restoredStateFor(freshState(), { accent: 'brand' }).accent).toBe('brand')
    expect(accentValue(restoredStateFor(freshState(), { accent: 'custom', accentCustom: '#123456' }))).toBe('#123456')
  })
  it('signing in to an existing account on a new phone: the account’s accent wins over the fresh one', () => {
    const fresh = freshState()
    const server = { ...clone(DEF), _ts: 10, accent: 'lime', workouts: [{ id: 'w1', d: '2026-10-01', entries: [] }] }
    // a guest copy with a workout of its own merges in under the server's settings
    const local = { ...fresh, _ts: 20, workouts: [{ id: 'w2', d: '2026-11-01', entries: [] }] }
    expect(mergeStates(server, local, { prefer: 'a' }).accent).toBe('brand')
    // the same with a server copy that never had the field
    const old = { ...server }; delete old.accent
    expect(accentKey(mergeStates(old, local, { prefer: 'a' }))).toBe('brand')
  })
  it('a backup or a server document laid over DEF without the field: coral', () => {
    const backup = { unit: 'kg', workouts: [{ id: 'w1' }] }
    expect(sanitizeAccent(Object.assign(clone(DEF), backup)).accent).toBe('brand')
    expect(sanitizeAccent(Object.assign(clone(DEF), { ...backup, accent: 'brand' })).accent).toBe('brand')
  })
  it('two legacy copies converge on coral', () => {
    const a = { ...clone(DEF), accent: 'lime', _ts: 10 }, b = { ...a, _ts: 20 }
    expect(mergeStates(a, b).accent).toBe('brand')
    const chosen = { ...a, edited: { accent: 10 } }
    expect(mergeStates(chosen, b).accent).toBe('lime')
  })
  it('an older app on the other end reads "brand" as a key it does not know and draws its own default', () => {
    const OLD = { lime: '#30d158', sky: '#0a84ff' }
    const S = { accent: 'brand' }
    expect(OLD[S.accent] ? S.accent : 'lime').toBe('lime')
    // and its next save carries the key on untouched, so this app still shows the brand coral
    expect(accentKey({ ...S, _ts: 2 })).toBe('brand')
  })
})

describe('a backup imported on this device', () => {
  afterEach(() => { localStorage.clear(); useStore.setState({ S: clone(DEF), user: null, ready: false }) })
  it('both historical and new backups use the same default', () => {
    useStore.setState({ S: freshState(), user: null, ready: true })
    useStore.getState().importBackup({ unit: 'kg', workouts: [{ id: 'w1', d: '2026-09-01', entries: [] }], routines: [] })
    expect(useStore.getState().S.accent).toBe('brand')
    useStore.getState().importBackup({ ...freshState(), workouts: [{ id: 'w2', d: '2026-09-02', entries: [] }] })
    expect(useStore.getState().S.accent).toBe('brand')
  })
})

describe('another account on this device', () => {
  afterEach(() => { localStorage.clear(); useStore.setState({ S: clone(DEF), user: null, ready: false }) })
  it('starts its new profile on the brand coral, and the account’s own copy brings its accent', () => {
    localStorage.setItem('gym_owner', 'user-1')
    useStore.setState({ S: { ...clone(DEF), accent: 'pink', workouts: [{ id: 'w1', d: '2026-09-01', entries: [] }] }, user: { id: 'user-1' } })
    useStore.getState().setUser({ id: 'user-2', name: 'Two' })
    expect(useStore.getState().S.accent).toBe('brand')
    expect(restoredStateFor(useStore.getState().S, { workouts: [{ id: 'w9' }] }).accent).toBe('brand')
  })
})

describe('the brand coral everywhere it is drawn', () => {
  it('carries the brand’s near-black, readable well past the 4.5:1 text bar', () => {
    expect(accentPair('brand')).toEqual({ accent: '#ff6b35', ink: '#101826' })
    expect(contrast('#ff6b35', '#101826')).toBeGreaterThan(4.5)
  })
  it('goes to the watches as it is, with its ink', () => {
    expect(watchAccent({ accent: 'brand' })).toEqual({ accent: '#ff6b35', onAccent: '#101826' })
    expect(watchAccent({ accent: 'lime', edited: { accent: 10 } })).toEqual({ accent: '#30d158', onAccent: '#000000' })
    expect(garminLook(watchAccent({ accent: 'brand' }))).toMatchObject({ accent: '#ff6b35', onAccent: '#101826' })
  })
  it('the ink of every preset reads at 3:1 (button text, large) or better on its swatch', () => {
    for (const [k, c] of Object.entries(ACCENTS)) expect(contrast(c, ACCENT_INK[k]), k).toBeGreaterThanOrEqual(3)
  })
})
