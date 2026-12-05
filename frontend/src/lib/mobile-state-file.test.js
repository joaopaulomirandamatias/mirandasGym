// The phone's durable copy of the profile (lib/mobile.js nativeSave / nativeLoad): written whole to
// a second file and moved over the first, so a write cut short never leaves half a file where the
// last good copy was (data safety, owner 2026-10-14).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ files: new Map(), failRename: false, failWrite: new Set() }))
vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    readFile: async ({ path }) => {
      if (!h.files.has(path)) throw new Error('File does not exist')
      return { data: h.files.get(path) }
    },
    writeFile: async ({ path, data }) => {
      if (h.failWrite.has(path)) throw new Error('No space left on device')
      h.files.set(path, data)
    },
    rename: async ({ from, to }) => {
      if (h.failRename) throw new Error('interrupted')
      h.files.set(to, h.files.get(from))
      h.files.delete(from)
    },
  },
}))

let M
beforeEach(async () => {
  h.files.clear(); h.failRename = false; h.failWrite.clear()
  M = await import('./mobile.js')
})

describe('the state file', () => {
  it('lands under its own name, with nothing left beside it', async () => {
    await M.nativeSave({ _ts: 1, workouts: ['a'] })
    expect([...h.files.keys()]).toEqual(['opengym-state.json'])
    expect(await M.nativeLoad()).toEqual({ _ts: 1, workouts: ['a'] })
  })

  it('a move cut short keeps both copies, and the later one is read', async () => {
    await M.nativeSave({ _ts: 1, workouts: ['a'] })
    h.failRename = true
    h.failWrite.add('opengym-state.json')          // and the plain write after it fails too
    await M.nativeSave({ _ts: 2, workouts: ['a', 'b'] })
    expect(JSON.parse(h.files.get('opengym-state.json'))._ts).toBe(1)
    expect(await M.nativeLoad()).toEqual({ _ts: 2, workouts: ['a', 'b'] })
  })

  it('keeps the owner of a successful copy when another account has the same timestamp and its write fails', async () => {
    const state = { _ts: 15, workouts: ['one'] }
    const owner = { owner: 'account-one', server: 'https://gym.example' }
    expect(await M.nativeSave(state, owner)).toBe(true)
    h.failWrite.add('opengym-state.next.json')

    expect(await M.nativeSave({ _ts: 15, workouts: ['two'] }, { ...owner, owner: 'account-two' })).toBe(false)
    expect(await M.nativeReadMirror()).toEqual({ state, binding: { v: 1, ...owner } })
    expect(await M.nativeLoad()).toEqual(state)
  })

  it('recovers a finalized staged copy with an older clock and protects it if promotion is still unavailable', async () => {
    const newest = { _ts: 15, workouts: ['newly adopted'] }
    const binding = { owner: 'account', server: 'https://gym.example' }
    await M.nativeSave({ _ts: 20, workouts: ['prior'] }, binding)
    h.failRename = true
    expect(await M.nativeSave(newest, binding)).toBe(true)
    vi.resetModules()   // cold start with the last full write still staged
    M = await import('./mobile.js')
    expect(await M.nativeReadMirror()).toEqual({ state: newest, binding: { v: 1, ...binding } })

    expect(await M.nativeSave({ _ts: 25, workouts: ['attempt'] }, binding)).toBe(false)
    expect(await M.nativeLoad()).toEqual(newest)
    h.failRename = false
    expect(await M.nativeSave({ _ts: 25, workouts: ['next'] }, binding)).toBe(true)
    expect(await M.nativeLoad()).toEqual({ _ts: 25, workouts: ['next'] })
  })

  it('accepts a legacy sidecar at timestamp zero and does not attach it to a newer-format copy', async () => {
    const state = { workouts: ['legacy'] }
    h.files.set('opengym-state.json', JSON.stringify(state))
    h.files.set('opengym-state-owner.json', JSON.stringify({ owner: 'legacy', ts: 0 }))
    expect(await M.nativeReadMirror()).toEqual({ state, binding: { owner: 'legacy' } })
    h.files.set('opengym-state-owner.json', JSON.stringify({ owner: 'legacy', ts: 1 }))
    expect(await M.nativeReadMirror()).toEqual({ state, binding: null })
    h.files.set('opengym-state-owner.json', JSON.stringify({ owner: 'legacy', ts: 0 }))
    await M.nativeSave(state)
    expect(await M.nativeReadMirror()).toEqual({ state, binding: { v: 1, owner: null, server: null } })
    expect(await M.nativeLoad()).toEqual(state)
  })

  it('a half-written main file is not the end: the other copy is read', async () => {
    await M.nativeSave({ _ts: 1, workouts: ['a'] })
    h.files.set('opengym-state.next.json', JSON.stringify({ _ts: 1, workouts: ['a'] }))
    h.files.set('opengym-state.json', '{"_ts":2,"workouts":["a",')
    expect(await M.nativeLoad()).toEqual({ _ts: 1, workouts: ['a'] })
  })

  it('an older leftover never wins over the main file', async () => {
    h.files.set('opengym-state.next.json', JSON.stringify({ _ts: 1 }))
    await M.nativeSave({ _ts: 5 })
    h.files.set('opengym-state.next.json', JSON.stringify({ _ts: 1 }))
    expect((await M.nativeLoad())._ts).toBe(5)
  })

  it('without a move (an older plugin), it writes the file itself as before', async () => {
    const { Filesystem } = await import('@capacitor/filesystem')
    const rename = Filesystem.rename
    delete Filesystem.rename
    try {
      await M.nativeSave({ _ts: 3 })
      expect([...h.files.keys()]).toEqual(['opengym-state.json'])
      expect((await M.nativeLoad())._ts).toBe(3)
    } finally { Filesystem.rename = rename }
  })
})
