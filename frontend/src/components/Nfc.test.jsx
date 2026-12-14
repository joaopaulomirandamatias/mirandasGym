// @vitest-environment happy-dom
// NFC stickers: the setup sheet writes what you chose (the plugin mocked), and a tapped sticker
// does the right thing in the app (start, open, check in, jump, offer to add, details).
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const m = vi.hoisted(() => {
  const state = { S: null, sheets: [], toasts: [], navs: [], write: null, onLink: null }
  state.store = () => ({
    S: state.S,
    user: state.user,
    ready: state.ready,
    sync: state.sync,
    config: state.config,
    update: mut => { const next = structuredClone(state.S); mut(next); state.S = next },
  })
  return state
})

vi.mock('../store/useStore.js', () => {
  const useStore = sel => (sel ? sel(m.store()) : m.store())
  useStore.getState = m.store
  return { useStore }
})
vi.mock('../store/useUI.js', () => {
  const ui = { openSheet: render => { m.sheets.push(render); return { close: vi.fn() } }, toast: msg => m.toasts.push(msg), shiftRestOwner: vi.fn() }
  const useUI = sel => (sel ? sel(ui) : ui)
  useUI.getState = () => ui
  return { useUI }
})
vi.mock('../lib/nav.js', () => ({ nav: (...a) => m.navs.push(a[0]), navToWorkout: () => m.navs.push('/workout') }))
vi.mock('../lib/nfc.js', () => ({
  nfcSupport: vi.fn(() => Promise.resolve({ supported: true, enabled: true })),
  writeTag: vi.fn((url, opts) => m.write(url, opts)),
  readTag: vi.fn(opts => m.read(opts)),
  cancelWrite: vi.fn(() => Promise.resolve()),
  onTagLink: vi.fn(cb => { m.onLink = cb; return () => { m.onLink = null } }),
}))
vi.mock('../sheets.jsx', () => ({
  startFlow: vi.fn(), confirmSheet: vi.fn(), exerciseDetailSheet: vi.fn(),
}))
vi.mock('../lib/budboost.js', () => ({ BUDBOOST_SERVER: 'https://budboost.com.br' }))

import { nfcStickerSheet, nfcExerciseSheet, nfcReadSheet, handleTagLink, useNfcTagLinks, addExerciseToSession, _resetNfcRunForTests } from './Nfc.jsx'
import { startFlow, confirmSheet, exerciseDetailSheet } from '../sheets.jsx'
import { cancelWrite, writeTag } from '../lib/nfc.js'
import { EXIDX } from '../lib/exercises.js'
import { BUD_BRANDING } from '../lib/brand.js'
import { setLang } from '../lib/i18n.js'

let host, root
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const render = async el => { await act(async () => { root.render(el) }); await flush() }
const openSheet = async () => { const r = m.sheets.at(-1); await render(<>{r(vi.fn())}</>) }
const click = async el => { await act(async () => { el.click() }); await flush() }
const button = text => [...host.querySelectorAll('button')].find(b => b.textContent.includes(text))
const today = () => new Date().getDay()
const EX_A = Object.keys(EXIDX)[0]
const EX_B = Object.keys(EXIDX)[1]
const NEW_STICKER = 'https://budboost.com.br/nfc#/nfc?'
const STICKER = BUD_BRANDING ? NEW_STICKER : 'https://opengym.ch/nfc?'

beforeEach(() => {
  m.S = { routines: [{ id: 'r1', name: 'Push', ex: [{ id: EX_A }] }], week: { [today()]: ['r1'] }, dayPlan: {}, workouts: [], queue: { ids: [] }, gymCards: [], customEx: [] }
  m.user = null; m.config = null
  m.ready = true; m.sync = { server: 'https://budboost.com.br' }
  m.sheets = []; m.toasts = []; m.navs = []
  m.write = () => Promise.resolve(true)
  m.read = () => Promise.resolve('https://opengym.ch/nfc?do=start')
  sessionStorage.clear()
  _resetNfcRunForTests()
  vi.clearAllMocks()
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  globalThis.location.hash = '#/home'
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe('setting up a sticker', () => {
  it('writes a start sticker by default, then says it is ready', async () => {
    nfcStickerSheet()
    await openSheet()
    expect(host.textContent).toContain('Set up an NFC sticker')
    // Without a membership code there is nothing to check in with: only the start choice shows.
    expect(host.textContent).not.toContain('Just check in')
    await click(button('Write sticker'))
    expect(writeTag).toHaveBeenCalledWith(STICKER + 'do=start', expect.objectContaining({ alert: expect.any(String) }))
    expect(host.textContent).toContain('Sticker ready')
  })

  it('a check-in sticker carries the chosen code when there are several', async () => {
    m.S.gymCards = [{ id: 'c1', label: 'City' }, { id: 'c2', label: 'Uni' }]
    m.S.lastGymCardId = 'c2'
    nfcStickerSheet()
    await openSheet()
    await click(button('Just check in'))
    expect(host.textContent).toContain('Which code')
    await click(button('City'))
    await click(button('Write sticker'))
    expect(writeTag).toHaveBeenCalledWith(STICKER + 'do=checkin&card=c1', expect.anything())
  })

  it('a failed write says why and offers to try again; a cancel goes quietly back', async () => {
    m.write = () => Promise.reject(Object.assign(new Error('x'), { code: 'too-small' }))
    nfcStickerSheet()
    await openSheet()
    await click(button('Write sticker'))
    expect(host.querySelector('[role=alert]').textContent).toContain('too small')
    m.write = () => Promise.reject(Object.assign(new Error('x'), { code: 'cancelled' }))
    await click(button('Try again'))
    expect(host.querySelector('[role=alert]')).toBeNull()
    expect(button('Write sticker')).toBeTruthy()
  })

  it('an exercise sticker points at that exercise', async () => {
    nfcExerciseSheet(EXIDX[EX_B])
    await openSheet()
    await click(button('Write sticker'))
    expect(writeTag).toHaveBeenCalledWith(STICKER + 'ex=' + EX_B, expect.anything())
  })
})

describe('a tapped sticker', () => {
  it('starts today’s workout through the usual Start', () => {
    expect(handleTagLink('https://opengym.ch/nfc?do=start', 1000)).toBe(true)
    expect(startFlow).toHaveBeenCalledWith(['r1'])
  })

  it('opens the running workout instead of starting another', () => {
    m.S.active = { start: 1, cur: 0, entries: [{ id: EX_A }] }
    handleTagLink('opengym://nfc?do=start', 1000)
    expect(startFlow).not.toHaveBeenCalled()
    expect(m.navs).toEqual(['/workout'])
  })

  it('the same tap twice does it once', () => {
    handleTagLink('https://opengym.ch/nfc?do=start', 1000)
    handleTagLink('https://opengym.ch/nfc?do=start', 1300)
    expect(startFlow).toHaveBeenCalledTimes(1)
  })

  it('the sticker just written is not acted on while the phone is still on it', async () => {
    nfcStickerSheet()
    await openSheet()
    await click(button('Write sticker'))
    handleTagLink('https://opengym.ch/nfc?do=start')
    expect(startFlow).not.toHaveBeenCalled()
    handleTagLink('https://opengym.ch/nfc?do=start', Date.now() + 5000)
    expect(startFlow).toHaveBeenCalledTimes(1)
  })

  it('a check-in sticker opens the code screen on its card', () => {
    m.S.gymCards = [{ id: 'c1' }, { id: 'c2' }]
    handleTagLink('https://opengym.ch/nfc?do=checkin&card=c2', 1000)
    expect(m.S.lastGymCardId).toBe('c2')
    expect(m.navs).toEqual(['/checkin'])
  })

  it('a machine sticker jumps to its exercise in the session', () => {
    m.S.active = { start: 1, cur: 0, entries: [{ id: EX_A, sets: [] }, { id: EX_B, sets: [] }] }
    handleTagLink('https://opengym.ch/nfc?ex=' + EX_B, 1000)
    expect(m.S.active.cur).toBe(1)
    expect(m.navs).toEqual(['/workout'])
    expect(m.toasts).toHaveLength(1)
  })

  it('asks before adding an exercise the session does not have', () => {
    m.S.active = { start: 1, cur: 0, routineIds: [], entries: [{ id: EX_A, sets: [{ w: 20, r: 5 }] }] }
    handleTagLink('https://opengym.ch/nfc?ex=' + EX_B, 1000)
    expect(confirmSheet).toHaveBeenCalledTimes(1)
    expect(m.S.active.entries).toHaveLength(1)
    confirmSheet.mock.calls[0][0].onConfirm()
    expect(m.S.active.entries.map(e => e.id)).toEqual([EX_A, EX_B])
    expect(m.S.active.cur).toBe(1)
  })

  it('outside a workout a machine sticker opens the exercise', () => {
    handleTagLink('opengym://exercise/' + EX_B, 1000)
    expect(exerciseDetailSheet).toHaveBeenCalledWith(EXIDX[EX_B])
  })

  it('keeps a saved out-of-plan exercise readable and prevents adding a new one by tag on Grátis', () => {
    const outside = '5965'
    m.user = { id: 'pilot' }
    m.config = { appAccess: { userId: 'pilot', tier: 'free', exerciseCatalog: 'basic' } }
    handleTagLink('opengym://exercise/' + outside, 1000)
    expect(exerciseDetailSheet).toHaveBeenCalledWith(EXIDX[outside])
    m.S.active = { id: 'active', start: 1, cur: 0, entries: [{ id: '0025', sets: [] }] }
    handleTagLink('opengym://exercise/' + outside, 6000)
    expect(confirmSheet).not.toHaveBeenCalled()
    expect(addExerciseToSession(outside)).toBe(-1)
    expect(m.S.active.entries).toHaveLength(1)
    m.S.active.entries.push({ id: outside, sets: [] })
    handleTagLink('opengym://exercise/' + outside, 11000)
    expect(m.S.active.cur).toBe(1)
  })

  it('checks access again when the tag confirmation is accepted after a downgrade', () => {
    m.user = { id: 'pilot' }
    m.S.active = { id: 'active', start: 1, cur: 0, entries: [{ id: '0025', sets: [] }] }
    handleTagLink('opengym://exercise/5965', 1000)
    expect(confirmSheet).toHaveBeenCalledOnce()
    m.config = { appAccess: { userId: 'pilot', tier: 'free', exerciseCatalog: 'basic' } }
    confirmSheet.mock.calls[0][0].onConfirm()
    expect(m.S.active.entries).toHaveLength(1)
  })

  it('an exercise this profile does not have just says so', () => {
    handleTagLink('https://opengym.ch/nfc?ex=nosuchexercise', 1000)
    expect(exerciseDetailSheet).not.toHaveBeenCalled()
    expect(m.toasts).toHaveLength(1)
  })

  it('leaves links that are not ours alone', () => {
    expect(handleTagLink('https://example.com/nfc?do=start', 1000)).toBe(false)
    expect(startFlow).not.toHaveBeenCalled()
  })

  it('one that opened the app waits until the app is set up', async () => {
    function Probe({ ready }) { useNfcTagLinks(ready, { branded: false }); return null }
    vi.useFakeTimers()
    try {
      await render(<Probe ready={false} />)
      m.onLink('https://opengym.ch/nfc?do=start')
      expect(startFlow).not.toHaveBeenCalled()
      await render(<Probe ready={true} />)
      await act(async () => { vi.runAllTimers() })
      expect(startFlow).toHaveBeenCalledWith(['r1'])
    } finally { vi.useRealTimers() }
  })
})

function LinkProbe({ ready = true, path = '/home', search = '', hash = '', leaveRoute }) {
  useNfcTagLinks(ready, { branded: true, location: { pathname: path, search, hash }, leaveRoute })
  return null
}

describe('the BudBoost NFC entry', () => {
  it('keeps a browser sticker across registration and login, then asks after the profile is adopted', async () => {
    const leaveRoute = vi.fn()
    m.ready = false
    await render(<LinkProbe ready={false} path="/nfc" search="?do=start" leaveRoute={leaveRoute} />)
    expect(leaveRoute).toHaveBeenCalledOnce()
    expect(confirmSheet).not.toHaveBeenCalled()
    await render(<LinkProbe ready={false} path="/cadastro" />)
    await render(null)

    m.ready = true
    m.user = { id: 'new-account' }
    m.sync.held = true
    await render(<LinkProbe ready={false} path="/entrar" />)
    expect(confirmSheet).not.toHaveBeenCalled()
    m.sync.held = false
    await render(<LinkProbe path="/home" />)
    expect(confirmSheet).toHaveBeenCalledOnce()
    expect(confirmSheet.mock.calls[0][0].title).toBe('Start today’s workout')
    expect(startFlow).not.toHaveBeenCalled()
    confirmSheet.mock.calls[0][0].onConfirm()
    expect(startFlow).toHaveBeenCalledWith(['r1'], { validate: expect.any(Function) })
    await render(null)
    await render(<LinkProbe />)
    expect(confirmSheet).toHaveBeenCalledOnce()
  })

  it('ignores a malformed hash and handles duplicate delivery only once', async () => {
    m.user = { id: 'owner' }
    await render(<LinkProbe path="/nfc" search="?do=start&do=checkin" />)
    await render(<LinkProbe path="/nfc" search="?do=start" hash="#workout" />)
    expect(confirmSheet).not.toHaveBeenCalled()
    await render(<LinkProbe path="/nfc" search="?do=start" />)
    m.onLink(NEW_STICKER + 'do=start')
    m.onLink(NEW_STICKER + 'do=start')
    expect(confirmSheet).toHaveBeenCalledOnce()
    await render(<LinkProbe />)
    expect(startFlow).not.toHaveBeenCalled()
  })

  it.each(['same', 'pairing still loading', 'other account', 'other server'])('checks the recovered owner on a native cold start (%s)', async outcome => {
    function NativeProbe({ ready }) { useNfcTagLinks(ready, { branded: true }); return null }
    m.ready = false
    m.user = { id: 'owner', name: 'Cached name' }
    if (outcome === 'pairing still loading') m.sync.server = null
    await render(<NativeProbe ready={false} />)
    expect(m.onLink(NEW_STICKER + 'do=start')).toBe(true)
    expect(confirmSheet).not.toHaveBeenCalled()
    m.ready = true
    m.user = { id: outcome === 'other account' ? 'other' : 'owner', name: 'Verified name' }
    if (outcome === 'other server') m.sync.server = 'https://other.example'
    if (outcome === 'pairing still loading') m.sync.server = 'https://budboost.com.br'
    await render(<NativeProbe ready />)
    expect(startFlow).not.toHaveBeenCalled()
    if (outcome === 'same' || outcome === 'pairing still loading') {
      expect(confirmSheet).toHaveBeenCalledOnce()
      confirmSheet.mock.calls[0][0].onConfirm()
      expect(startFlow).toHaveBeenCalledWith(['r1'], { validate: expect.any(Function) })
    } else expect(confirmSheet).not.toHaveBeenCalled()
  })

  it.each(['account', 'session', 'server', 'held'])('cannot confirm after a change of %s', async change => {
    m.user = { id: 'owner' }
    await render(<LinkProbe />)
    m.onLink(NEW_STICKER + 'do=checkin&card=c1')
    const { onConfirm } = confirmSheet.mock.calls[0][0]
    m.S.gymCards = [{ id: 'c1', value: 'private' }]
    if (change === 'account') m.user = { id: 'other' }
    if (change === 'session') m.user = { id: 'owner' }
    if (change === 'server') m.sync.server = 'https://other.example'
    if (change === 'held') m.sync.held = true
    onConfirm()
    expect(m.navs).toEqual([])
    expect(m.S.lastGymCardId).toBeUndefined()
    expect(startFlow).not.toHaveBeenCalled()
  })

  it('does not reopen the request after cancelling a confirmation', async () => {
    m.ready = false
    await render(<LinkProbe ready={false} path="/nfc" search="?ex=0025" />)
    m.ready = true
    m.user = { id: 'owner' }
    await render(<LinkProbe />)
    expect(confirmSheet).toHaveBeenCalledOnce()
    // Dismissing the confirmation leaves its callback unused, including after a full reload.
    await render(null)
    await render(<LinkProbe />)
    expect(confirmSheet).toHaveBeenCalledOnce()
    expect(exerciseDetailSheet).not.toHaveBeenCalled()
  })
})

describe('reading a sticker inside the app', () => {
  it('shows the reader in Portuguese (Brazil)', async () => {
    await setLang('pt-BR')
    try {
      nfcReadSheet()
      await openSheet()
      expect(host.textContent).toContain('Ler adesivo NFC')
      expect(button('Escanear')).toBeTruthy()
    } finally { await setLang('en') }
  })

  it('handles a legacy sticker without loading its old website', async () => {
    m.user = { id: 'owner' }
    m.S.gymCards = [{ id: 'city', value: 'p1' }, { id: 'park', value: 'p2' }]
    m.read = () => Promise.resolve('https://opengym.ch/nfc?do=checkin&card=park')
    nfcReadSheet()
    await openSheet()
    await click(button('Scan'))
    expect(m.S.lastGymCardId).toBe('park')
    expect(m.navs).toEqual(['/checkin'])
  })

  it('cancels the native operation and ignores a tag that arrives afterwards', async () => {
    let resolve
    m.read = () => new Promise(r => { resolve = r })
    nfcReadSheet()
    await openSheet()
    await click(button('Scan'))
    await click(button('Cancel'))
    await act(async () => resolve(NEW_STICKER + 'do=start'))
    expect(cancelWrite).toHaveBeenCalledOnce()
    expect(startFlow).not.toHaveBeenCalled()
  })

  it('ignores a tag from a read started before the account changed', async () => {
    let resolve
    m.user = { id: 'owner' }
    m.read = () => new Promise(r => { resolve = r })
    nfcReadSheet()
    await openSheet()
    await click(button('Scan'))
    m.user = { id: 'other' }
    await act(async () => resolve(NEW_STICKER + 'do=start'))
    expect(startFlow).not.toHaveBeenCalled()
  })
})

describe('addExerciseToSession', () => {
  it('does nothing without a session', () => {
    m.S.active = null
    expect(addExerciseToSession(EX_B)).toBe(-1)
  })
})
