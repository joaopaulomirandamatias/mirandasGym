// @vitest-environment happy-dom
// "Share with a friend": the sheet builds the link and hands it to the share sheet (weights and
// name only when switched on), a routine too big for a link goes as a plan file, and a link that
// comes in opens a preview whose Add puts a new routine next to the ones already there.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const m = vi.hoisted(() => {
  const state = { S: null, sheets: [], toasts: [], navs: [], user: null, sync: null, native: {} }
  state.store = () => ({
    S: state.S, user: state.user, sync: state.sync,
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
  const ui = { openSheet: render => { m.sheets.push(render); return { close: vi.fn() } }, toast: msg => m.toasts.push(msg) }
  const useUI = sel => (sel ? sel(ui) : ui)
  useUI.getState = () => ui
  return { useUI }
})
vi.mock('../lib/nav.js', () => ({ nav: to => m.navs.push(to) }))
vi.mock('@capacitor/app', () => ({ App: {
  addListener: async (_name, callback) => { m.native.notify = callback; return { remove: m.native.remove } },
  getLaunchUrl: () => new Promise(resolve => { m.native.launch = resolve }),
} }))

import { shareRoutineSheet, openRoutinePayload, incomingLink, _resetRoutineLinksForTests } from './RoutineShare.jsx'
import { routinePayloadFromUrl, decodePayload, encodePayload, routineLinkBundle } from '../lib/routine-link.js'
import { EXIDX } from '../lib/exercises.js'
import { BUD_BRANDING } from '../lib/brand.js'

const appName = BUD_BRANDING ? 'BudBoost' : 'openGym'

const BENCH = '0025'
let host, root
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)) })
const render = async el => { await act(async () => { root.render(el) }); await flush() }
const openSheet = async () => { const r = m.sheets.at(-1); await render(<>{r(vi.fn())}</>) }
const click = async el => { await act(async () => { el.click() }); await flush() }
const button = text => [...host.querySelectorAll('button')].find(b => b.textContent.includes(text))
const push = { id: 'r1', name: 'Push Day', ex: [{ id: BENCH, sets: 3, reps: 8, weight: 80 }] }

beforeEach(() => {
  m.S = { unit: 'kg', routines: [push], week: {}, customEx: [], workouts: [] }
  m.sheets = []; m.toasts = []; m.navs = []; m.user = { name: 'Alex' }
  m.sync = null; m.native = { remove: vi.fn() }
  sessionStorage.clear()
  _resetRoutineLinksForTests()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete navigator.share
})

describe('Share with a friend', () => {
  it('shares a link with a short text, without weights or name by default', async () => {
    const share = vi.fn(() => Promise.resolve())
    navigator.share = share
    shareRoutineSheet(push)
    await openSheet()
    await click(button('Share link'))
    // The link is compressed (CompressionStream), which can outlast a few ticks on a busy CI
    // runner: wait for the share sheet. A late one would land in the next test's share mock.
    await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1), { timeout: 5000 })
    const { url, text } = share.mock.calls[0][0]
    expect(text).toBe(`Here’s my Push Day on ${appName} 💪`)
    // The web app on a server links to that server's own hash route (#1337), not opengym.ch/r.
    expect(url.startsWith(location.origin + '/#/r/1.'), url).toBe(true)
    const data = await decodePayload(routinePayloadFromUrl(url))
    expect(data.routines[0].ex[0].weight).toBeUndefined()
    expect(data.from).toBeUndefined()
  })

  it('takes the weights and the name along when switched on', async () => {
    const share = vi.fn(() => Promise.resolve())
    navigator.share = share
    shareRoutineSheet(push)
    await openSheet()
    const [weights, name] = host.querySelectorAll('[role="switch"]')
    await click(weights)
    await click(name)
    expect(host.querySelector('input').value).toBe('Alex')
    await click(button('Share link'))
    await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1), { timeout: 5000 })
    const data = await decodePayload(routinePayloadFromUrl(share.mock.calls[0][0].url))
    expect(data.routines[0].ex[0].weight).toBe(80)
    expect(data.from).toBe('Alex')
  })

  it('a routine too big for a link goes as a plan file with the chosen sharing options', async () => {
    const big = { id: 'b', name: 'Everything', ex: Object.keys(EXIDX).slice(0, 120).map(id => ({ id, sets: 3, reps: 8, weight: 80, note: 'a note to make it long ' + id })) }
    const share = vi.fn()
    navigator.share = share
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn()
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    shareRoutineSheet(big)
    await openSheet()
    await click(button('Share link'))
    // Compressing 120 exercises can outlast a few ticks on a slow CI runner: wait for the result.
    await vi.waitFor(() => expect(clicks).toHaveBeenCalled(), { timeout: 5000 })
    expect(share).not.toHaveBeenCalled()
    const [file] = URL.createObjectURL.mock.calls[0]
    const bundle = JSON.parse(await file.text())
    expect(bundle.routines[0].ex).toHaveLength(120)
    expect(bundle.routines[0].ex.every(e => e.weight === undefined)).toBe(true)
    expect(bundle.from).toBeUndefined()
    expect(m.toasts.at(-1)).toMatch(/plan file/)
    clicks.mockRestore()
  })
})

describe('an incoming routine link', () => {
  it('keeps a BudBoost share through a sign-in reload and opens it once after setup', async () => {
    const address = location.href
    const payload = await encodePayload(routineLinkBundle(m.S, push), { compress: false })
    const mount = useRoutineLinks => function LinkListener({ ready }) { useRoutineLinks(ready); return null }
    vi.stubEnv('VITE_BUDBOOST_BRAND', '1')
    try {
      history.replaceState(null, '', '/#/r/' + payload)
      vi.resetModules()
      const FirstPage = mount((await import('./RoutineShare.jsx')).useRoutineLinks)
      await render(<FirstPage ready={false} />)
      expect(location.hash).toBe('#/plan')
      expect(m.sheets).toHaveLength(0)

      history.replaceState(null, '', '/?oidc=signed-in#/')
      await render(null)
      vi.resetModules()
      const AfterLogin = mount((await import('./RoutineShare.jsx')).useRoutineLinks)
      await render(<AfterLogin ready={false} />)
      expect(m.sheets).toHaveLength(0)
      await render(<AfterLogin ready />)
      await vi.waitFor(() => expect(m.sheets).toHaveLength(1))
      expect(m.S.routines).toHaveLength(1)
      await render(null)
      await render(<AfterLogin ready />)
      expect(m.sheets).toHaveLength(1)
    } finally {
      history.replaceState(null, '', address)
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
  it('opens a preview, and Add puts a new routine next to yours', async () => {
    const payload = await encodePayload(routineLinkBundle(m.S, push, { weights: true, from: 'Sam' }))
    expect(await openRoutinePayload(payload)).toBe(true)
    await openSheet()
    expect(host.textContent).toContain('Push Day')
    expect(host.textContent).toContain('From Sam')
    await click(button('Add to my routines'))
    expect(m.S.routines).toHaveLength(2)
    expect(m.S.routines[0]).toEqual(push)
    expect(m.S.routines[1].name).toBe('Push Day (from Sam)')
    expect(m.navs.at(-1)).toBe('/plan/r/' + m.S.routines[1].id)
  })

  it('shows a friend’s own exercise as they typed it, and catalogue names in their casing', async () => {
    m.S.customEx = [{ id: 'c-turm', n: 'am Turm', bp: 'back', eq: 'cable', custom: true }]
    const pull = { id: 'r2', name: 'Pull', ex: [{ id: 'c-turm', sets: 3, reps: 10, weight: 40 }, { id: BENCH, sets: 3, reps: 8, weight: 80 }] }
    const payload = await encodePayload(routineLinkBundle(m.S, pull, { weights: true }))
    m.S.customEx = []
    expect(await openRoutinePayload(payload)).toBe(true)
    await openSheet()
    const names = [...host.querySelectorAll('.item .tt')]
    expect(names.map(n => n.textContent)).toEqual(['am Turm', 'Barbell Bench Press'])
    // no CSS on top that would title-case it again
    expect(names.every(n => !n.classList.contains('capitalize'))).toBe(true)
  })
  it('says why a broken or newer link does not open', async () => {
    expect(await openRoutinePayload('1.j.bm9wZQ')).toBe(false)
    expect(m.toasts.at(-1)).toBe('This routine link is broken or cut off.')
    expect(await openRoutinePayload('9.d.abc')).toBe(false)
    expect(m.toasts.at(-1)).toBe(`This link is from a newer ${appName}. Update the app to open it.`)
    expect(m.sheets).toHaveLength(0)
  })
})

describe('links that open the app', () => {
  it('opens one native invite and waits for profile adoption before previewing a native routine', async () => {
    vi.stubEnv('VITE_BUDBOOST_BRAND', '1')
    vi.stubEnv('VITE_MOBILE', '1')
    vi.resetModules()
    try {
      const { useRoutineLinks } = await import('./RoutineShare.jsx')
      const onInvite = vi.fn()
      const code = 'A'.repeat(22)
      const challenge = 'https://budboost.com.br/abrir/desafios#/desafios?convite=' + code
      const payload = await encodePayload(routineLinkBundle(m.S, push), { compress: false })
      const routine = 'https://budboost.com.br/abrir/rotina#/r/' + payload
      const Listener = ({ ready }) => { useRoutineLinks(ready, onInvite); return null }

      m.sync = { held: true }
      await render(<Listener ready={false} />)
      await vi.waitFor(() => expect(m.native.launch).toEqual(expect.any(Function)))
      m.native.notify({ url: challenge })
      m.native.launch({ url: challenge })
      expect(onInvite).toHaveBeenCalledExactlyOnceWith(code)
      m.native.notify({ url: 'https://elsewhere.test/#/r/' + payload })
      m.native.notify({ url: routine })
      await flush()
      expect(m.sheets).toHaveLength(0)

      m.sync = { held: false }
      await render(<Listener ready />)
      await vi.waitFor(() => expect(m.sheets).toHaveLength(1))
      expect(m.S.routines).toEqual([push])
      expect(onInvite).toHaveBeenCalledTimes(1)
      await render(null)
      await vi.waitFor(() => expect(m.native.remove).toHaveBeenCalledTimes(1))
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
  it('tells a friend’s routine from a whole library routine', () => {
    expect(incomingLink('https://opengym.ch/r#1.j.e30')).toEqual({ payload: '1.j.e30' })
    expect(incomingLink('https://opengym.ch/routines/bar-and-floor/')).toMatchObject({ link: { kind: 'routine', slug: 'bar-and-floor' } })
    expect(incomingLink('https://opengym.ch/routines/submit/')).toMatchObject({ link: { kind: 'page', browserUrl: 'https://opengym.ch/routines/submit/index.html' } })
    expect(incomingLink('https://lib.example/routines/a/')).toBe(null)
    expect(incomingLink('https://lib.example/routines/a/', 'https://lib.example/routines/index.json')).toMatchObject({ link: { slug: 'a' } })
    expect(incomingLink('https://opengym.ch/nfc?do=start')).toBe(null)
  })
})
