// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/api.js', () => ({ api: vi.fn(), setRemoteAuth: vi.fn() }))
vi.mock('./useUI.js', () => ({ useUI: { getState: () => ({ toast: vi.fn() }) } }))

import { api } from '../lib/api.js'
import { DEF, useStore } from './useStore.js'

const user = { id: 'recovery-fixture', name: 'Recovery' }
const config = { sync_recovery: true }
const workout = id => ({ id, d: '2026-12-12', start: 1, entries: [] })
const snapshot = (...ids) => ({ ...structuredClone(DEF), workouts: ids.map(workout), _ts: 100 })
const sync = { offline: false, auth: false, pending: false, lastError: null, lastSynced: 0 }
const success = rev => ({ ok: true, rev, wid: `write-${rev}` })
const puts = () => api.mock.calls.filter(([path, opts]) => path === '/api/data' && opts?.method === 'PUT').map(([, opts]) => JSON.parse(opts.body))
const workoutIds = push => push.state.workouts.map(row => row.id).sort()
const initialize = (S, rev = 3, wid = 'write-3') => {
  localStorage.setItem('gym_sync', JSON.stringify({ rev, ts: S._ts, wid }))
  useStore.setState({ S, user, ready: true, config, sync: { ...sync } })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  localStorage.clear()
  localStorage.setItem('gym_user', JSON.stringify(user))
  localStorage.setItem('gym_owner', user.id)
  api.mockReset()
})
afterEach(() => {
  useStore.setState({ user: null, ready: false, config: null })
  vi.clearAllTimers()
  vi.useRealTimers()
  localStorage.clear()
})

describe('sync recovery provenance', () => {
  it('carries pending and later offline edits through a reload, then keeps edits made during the push', async () => {
    const baseline = snapshot('original')
    initialize(baseline)
    api.mockResolvedValueOnce({ state: baseline, rev: 3 }).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await useStore.getState().pullState()
    useStore.getState().update(s => { s.workouts.push(workout('failed-push')) })
    await useStore.getState().pushState()
    expect(useStore.getState().sync.offline).toBe(true)
    expect(puts()[0].recovery).toBeUndefined()
    useStore.getState().update(s => { s.workouts.push(workout('logged-offline')) })

    useStore.setState({ user: null, ready: false })
    vi.resetModules()
    const { useStore: reloaded } = await import('./useStore.js')
    reloaded.setState({ ready: true, config })
    let finish
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pushing = reloaded.getState().pushState()
    expect(puts()[1].recovery.offline.sort()).toEqual(['failed-push', 'logged-offline'])
    reloaded.getState().update(s => { s.workouts.find(w => w.id === 'logged-offline').note = 'Edit during upload' })
    finish(success(4))
    await pushing

    api.mockResolvedValueOnce(success(5))
    await reloaded.getState().pushState()
    expect(puts()[2].recovery).toEqual({ offline: ['logged-offline'] })
    api.mockResolvedValueOnce(success(6))
    await reloaded.getState().pushState()
    expect(puts()[3].recovery).toBeUndefined()
    reloaded.getState().setUser(null)
  })

  it('labels the imported workouts without labeling unrelated workouts merged into the backup', async () => {
    const baseline = snapshot('other-server-device')
    initialize(baseline)
    useStore.getState().importBackup(snapshot('from-backup'), { mergeWith: { state: baseline, rev: 3 } })
    api.mockResolvedValueOnce(success(4))
    await useStore.getState().pushState()
    expect(workoutIds(puts()[0])).toEqual(['from-backup', 'other-server-device'])
    expect(puts()[0].recovery).toEqual({ backup: ['from-backup'] })
  })

  it.each([
    { name: 'a smaller revision', rev: 2, older: { ...snapshot('unchanged'), _wid: 'write-2' }, marked: ['restored'] },
    { name: 'a different branch at the same revision', rev: 3, older: { ...snapshot('unchanged'), _wid: 'different-3' }, marked: ['restored'] },
    { name: 'a missing document', rev: 0, older: null, marked: ['restored', 'unchanged'] },
    { name: 'a newer revision with incomplete ancestry', rev: 4, older: { ...snapshot('unchanged'), _wid: 'other-4' }, marked: null },
  ])('attaches server-copy recovery only with evidence from $name', async ({ rev, older, marked }) => {
    initialize(snapshot('unchanged', 'restored'))
    api.mockResolvedValueOnce({ state: older, rev }).mockResolvedValueOnce(success(rev + 1))
    await useStore.getState().pullState()
    expect(workoutIds(puts()[0])).toEqual(['restored', 'unchanged'])
    expect(puts()[0].recovery?.serverCopy.sort() ?? null).toEqual(marked)
  })

  it('leaves the normal PUT unchanged when its server does not advertise recovery hints', async () => {
    initialize(snapshot('old'))
    useStore.setState({ config: { sync_recovery: false } })
    useStore.getState().importBackup(snapshot('from-backup'))
    api.mockResolvedValueOnce(success(4))
    await useStore.getState().pushState()
    expect(workoutIds(puts()[0])).toEqual(['from-backup'])
    expect(puts()[0].recovery).toBeUndefined()
  })
})
