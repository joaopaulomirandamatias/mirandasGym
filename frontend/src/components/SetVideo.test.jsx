// @vitest-environment happy-dom
// A set's own form video on screen (components/SetVideo.jsx): the sheet that films it (the camera
// or the phone's videos, the caps of the server in force, where it is kept, said once that it stays
// private), the player, and an exercise's "Your form videos" with two dates side by side. The
// ingest is mocked (lib/media-ingest.js has its own tests); the rest is the real store.
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'

const h = vi.hoisted(() => ({ ingest: null }))
const review = vi.hoisted(() => vi.fn())
vi.mock('../lib/buddy-video.js', async importOriginal => ({
  ...await importOriginal(), reviewPress: review,
}))
vi.mock('../lib/media-ingest.js', () => ({ ingestMediaFile: (...a) => h.ingest(...a) }))

import { DEF, useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { _setLangState } from '../lib/i18n-core.js'
import { bindUI } from './ui.jsx'
import { createMediaStore, memoryBackend, _setMediaStore } from '../lib/media-store.js'
import { filmSetSheet, FormVideosSection, FormVideoPlayer, CompareVideos } from './SetVideo.jsx'
import { formVideosFor } from '../lib/set-videos.js'

bindUI(useUI)

const mounted = []
const S = () => useStore.getState().S
const hex = n => n.toString(16).padStart(2, '0').repeat(32)
const video = (n, extra = {}) => ({ kind: 'video', hash: hex(n), mime: 'video/mp4', size: 400000, width: 720, height: 1280, dur: 6, codec: 'avc1', poster: { hash: hex(n + 100), mime: 'image/webp', size: 2000, width: 270, height: 480 }, at: 1, ...extra })
const MediaError = (code, extra) => Object.assign(new Error(code), { code, ...extra })
const CAPS = { imageMB: 2, gifMB: 8, videoMB: 25, videoSec: 30, quotaMB: 200, workouts: true, days: true }

function render(el) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => root.render(el))
  return host
}
function renderTop() {
  const sheet = useUI.getState().sheets.at(-1)
  return render(sheet.render(() => useUI.getState().closeSheet(sheet.id)))
}
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function choose(host, which = 'capture') {
  const input = which === 'capture' ? host.querySelector('input[type="file"][capture]') : host.querySelector('input[type="file"]:not([capture])')
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'VID_0001.MOV', { type: 'video/quicktime' })], configurable: true })
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.dynamicImportSettled()
  })
  await settle()
}
const active = () => ({ id: 'live', d: '2026-10-28', start: 1, name: 'Legs', entries: [{ id: '0043', target: { sets: 2, reps: 5 }, sets: [{ w: 100, r: 5, done: true }, { w: 100, r: 5, done: false }] }] })

let media
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  useUI.setState({ sheets: [], toastMsg: '' })
  useStore.setState({ S: { ...structuredClone(DEF), active: active(), workouts: [] }, user: null, config: null })
  _setLangState('en', null, null, null)
  document.body.innerHTML = ''
  media = createMediaStore({ ...memoryBackend(), persistent: true, name: 'test' }, { objectURL: { createObjectURL: () => 'blob:t/1', revokeObjectURL() {} } })
  _setMediaStore(media)
  h.ingest = vi.fn(async () => {
    const r = video(1)
    return { media: r, blobs: [{ hash: r.hash, blob: new Blob(['main']), mime: r.mime }, { hash: r.poster.hash, blob: new Blob(['poster']), mime: 'image/webp' }], warnings: [] }
  })
})
afterEach(() => {
  act(() => { mounted.splice(0).forEach(root => root.unmount()) })
  _setMediaStore(null)
})

describe('filming a set', () => {
  it('records with the back camera or picks a video, and puts it on that set', async () => {
    filmSetSheet({ entry: 0, set: 1 }, 'Film Set 2')
    const host = renderTop()
    expect(host.querySelector('h3').textContent).toBe('Film Set 2')
    const cam = host.querySelector('input[type="file"][capture]')
    expect(cam.getAttribute('capture')).toBe('environment')
    expect(cam.getAttribute('accept')).toBe('video/*')
    expect(host.querySelector('input[type="file"]:not([capture])').getAttribute('accept')).toBe('video/*')
    // Said once, here: they stay private.
    expect(host.textContent).toContain('Only for you. Your videos never go to the Coach, MCP, share cards, Wrapped or PDFs.')
    await choose(host)
    const set = S().active.entries[0].sets[1]
    expect(set.media.map(m => m.hash)).toEqual([hex(1)])
    expect('local' in set.media[0]).toBe(false)   // a phone in local mode: kept here anyway, nothing to flag
    expect(await media.has(hex(1))).toBe(true)
    expect(useUI.getState().sheets).toHaveLength(0)
    expect(useUI.getState().toastMsg).toBe('Video saved with this set')
  })

  it('holds the video to the server\'s caps, and says why one is refused', async () => {
    useStore.setState({ user: { id: 'u1' }, config: { media: { ...CAPS, sets: true } } })
    filmSetSheet({ entry: 0, set: 0 }, 'Film Set 1')
    const host = renderTop()
    expect(host.textContent).toContain('Up to 30 seconds.')
    h.ingest = vi.fn(async () => { throw MediaError('too-long', { sec: 30 }) })
    await choose(host, 'library')
    expect(h.ingest.mock.calls[0][1]).toMatchObject({ videoMB: 25, videoSec: 30 })
    expect(useUI.getState().toastMsg).toBe('That video is too long. Max 30 seconds.')
    expect('media' in S().active.entries[0].sets[0]).toBe(false)
    h.ingest = vi.fn(async () => { throw MediaError('too-large', { mb: 25 }) })
    await choose(host, 'library')
    expect(useUI.getState().toastMsg).toBe('That file is too big. Max 25 MB.')
  })

  it('refuses a photo: a set gets a video', async () => {
    h.ingest = vi.fn(async () => ({ media: { kind: 'image', hash: hex(3), mime: 'image/webp', size: 10, width: 2, height: 2, at: 1 }, blobs: [], warnings: [] }))
    filmSetSheet({ entry: 0, set: 0 }, 'Film Set 1')
    const host = renderTop()
    await choose(host)
    expect('media' in S().active.entries[0].sets[0]).toBe(false)
    expect(useUI.getState().toastMsg).toBe('That’s a photo. Pick a video for a set.')
  })

  it('signed in: "Keep videos on this phone only" marks it, and a server that keeps none does by itself', async () => {
    useStore.setState({ user: { id: 'u1' }, config: { media: { ...CAPS, sets: true } } })
    filmSetSheet({ entry: 0, set: 0 }, 'Film Set 1')
    let host = renderTop()
    const sw = host.querySelector('button[role="switch"]')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    act(() => { sw.click() })
    expect(S().formVideoLocal).toBe(true)
    await choose(host)
    expect(S().active.entries[0].sets[0].media[0].local).toBe(true)

    // A server from before v1.4.4 (no media.sets): no switch, a note, and kept here.
    useStore.setState({ S: { ...S(), formVideoLocal: undefined, active: active() }, config: { media: CAPS } })
    filmSetSheet({ entry: 0, set: 1 }, 'Film Set 2')
    host = renderTop()
    expect(host.querySelector('button[role="switch"]')).toBeNull()
    expect(host.textContent).toContain('Your server doesn’t keep set videos, so this one stays on this phone.')
    await choose(host)
    expect(S().active.entries[0].sets[1].media[0].local).toBe(true)
  })
})

describe('on-device Buddy review', () => {
  const invited = { id: 'tester', buddyVideoPilot: true }
  const clip = video(7, { local: true })
  const button = (host, text) => [...host.querySelectorAll('button')].find(el => el.textContent.includes(text))
  beforeEach(async () => {
    vi.stubEnv('VITE_BUDBOOST_VIDEO_PILOT', '1')
    review.mockReset()
    useStore.setState({ user: invited })
    await media.put(clip.hash, new Blob(['set']), { mime: clip.mime })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('requires the invited account, supported exercise and pilot build', async () => {
    const other = render(<FormVideoPlayer m={clip} exId="0274" />)
    const host = render(<FormVideoPlayer m={clip} exId="0405" />)
    await settle()
    expect(other.querySelector('.fv-buddy')).toBeNull()
    expect(host.querySelector('.fv-buddy')).toBeTruthy()
    act(() => useStore.setState({ user: { id: 'other' } }))
    expect(host.querySelector('.fv-buddy')).toBeNull()
    vi.stubEnv('VITE_BUDBOOST_VIDEO_PILOT', '0')
    act(() => useStore.setState({ user: invited }))
    expect(host.querySelector('.fv-buddy')).toBeNull()
    expect(review).not.toHaveBeenCalled()
  })

  it('keeps review clips local by default, even when the server accepts them', async () => {
    useStore.setState({ config: { media: { ...CAPS, sets: true } } })
    act(() => useStore.getState().update(s => { s.active.entries[0].id = '0405' }))
    filmSetSheet({ entry: 0, set: 0 }, 'Set 1')
    const host = renderTop()
    expect(host.querySelector('[role="switch"]').getAttribute('aria-checked')).toBe('true')
    await choose(host)
    expect(S().active.entries[0].sets[0].media[0].local).toBe(true)
    expect(S().formVideoLocal).toBeUndefined()
  })

  it('drops a pending selection when the account changes during video processing', async () => {
    act(() => useStore.getState().update(s => { s.active.entries[0].id = '0405' }))
    filmSetSheet({ entry: 0, set: 0 }, 'Set 1')
    const host = renderTop()
    const ingest = h.ingest
    h.ingest = vi.fn(async () => {
      useStore.setState({ user: { id: 'other' } })
      return ingest()
    })
    await choose(host)
    expect(S().active.entries[0].sets[0].media).toBeUndefined()
  })

  it('allows a one-clip sync without changing the storage preference for future recordings', async () => {
    useStore.setState({ config: { media: { ...CAPS, sets: true } } })
    act(() => useStore.getState().update(s => { s.active.entries[0].id = '0405'; s.formVideoLocal = true }))
    filmSetSheet({ entry: 0, set: 0 }, 'Set 1')
    const host = renderTop()
    act(() => host.querySelector('[role="switch"]').click())
    expect(host.textContent).toContain('This video will sync')
    await choose(host)
    expect(S().active.entries[0].sets[0].media[0].local).toBeUndefined()
    expect(S().formVideoLocal).toBe(true)
    filmSetSheet({ entry: 0, set: 1 }, 'Set 2')
    expect(renderTop().querySelector('[role="switch"]').getAttribute('aria-checked')).toBe('true')
  })

  it('guides filming and jumps to one complete rep without writing analysis into a workout', async () => {
    act(() => useStore.getState().update(s => { s.active.entries[0].id = '0405' }))
    filmSetSheet({ entry: 0, set: 0 }, 'Set 1')
    expect(renderTop().textContent).toContain('film from the front')
    const host = render(<FormVideoPlayer m={clip} exId="0405" />)
    await settle()
    const state = structuredClone(S())
    review.mockResolvedValue({ status: 'ok', reps: [{ start: 1.2, peak: 2.5, end: 4.2 }] })
    await act(async () => button(host, 'Analyze reps').click())
    expect(review).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('Up 1.3 s')
    expect(host.textContent).toContain('Down 1.7 s')
    const player = host.querySelector('.fv-stage video')
    const demo = host.querySelector('.fv-reference video')
    demo.pause = vi.fn()
    player.play = vi.fn().mockResolvedValue()
    player.pause = vi.fn()
    await act(async () => button(host, 'Rep 1').click())
    expect(player.currentTime).toBe(1.2)
    expect(player.play).toHaveBeenCalledOnce()
    expect(demo.pause).toHaveBeenCalledOnce()
    act(() => { player.currentTime = 4.3; player.dispatchEvent(new Event('timeupdate')) })
    expect(player.pause).toHaveBeenCalled()
    expect(S()).toEqual(state)
  })

  it('rejects stale results after cancellation and account changes', async () => {
    const host = render(<FormVideoPlayer m={clip} exId="0405" />)
    await settle()
    let resolve
    review.mockImplementation(() => new Promise(r => { resolve = r }))
    act(() => button(host, 'Analyze reps').click())
    act(() => button(host, 'Cancel').click())
    expect(review.mock.calls[0][1].aborted).toBe(true)
    await act(async () => resolve({ status: 'inconclusive', reason: 'angle' }))
    expect(host.textContent).not.toContain('Inconclusive')
    act(() => button(host, 'Analyze reps').click())
    act(() => useStore.setState({ user: { id: 'next', buddyVideoPilot: true } }))
    expect(review.mock.calls[1][1].aborted).toBe(true)
    await act(async () => resolve({ status: 'inconclusive', reason: 'incomplete' }))
    expect(host.textContent).not.toContain('Inconclusive')
    expect(button(host, 'Analyze reps')).toBeTruthy()
  })

  it('uses the longest detected cycle as the scale for both phases and starts without points', async () => {
    const host = render(<FormVideoPlayer m={clip} exId="0405" />)
    await settle()
    review.mockResolvedValue({
      status: 'ok', frames: [{ seconds: 0, landmarks: [] }],
      reps: [{ start: 1, peak: 2, end: 3 }, { start: 4, peak: 7, end: 8 }],
    })
    await act(async () => button(host, 'Analyze reps').click())
    expect([...host.querySelectorAll('.fv-tempo span')].map(el => el.style.width)).toEqual(['25%', '25%', '75%', '25%'])
    const toggle = button(host, 'Show points')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    act(() => useStore.setState({ user: null }))
    expect(host.querySelector('.fv-stage svg')).toBeNull()
    expect(host.querySelector('.fv-tempo')).toBeNull()
  })

  it('shows re-recording guidance instead of a count for an unclear angle', async () => {
    const host = render(<FormVideoPlayer m={clip} exId="0405" />)
    await settle()
    review.mockResolvedValue({ status: 'inconclusive', reason: 'angle' })
    await act(async () => button(host, 'Analyze reps').click())
    expect(host.textContent).toContain('in front of the bench')
    expect(host.querySelector('.fv-reps')).toBeNull()
  })
})

describe('playing one', () => {
  it('loops muted inline with controls, and switches to half speed', async () => {
    await media.put(hex(1), new Blob(['main']), { mime: 'video/mp4', pending: true })
    const host = render(<FormVideoPlayer m={video(1)} label="Set 1" />)
    await settle()
    const v = host.querySelector('video')
    expect(v).not.toBeNull()
    expect(v.muted).toBe(true)
    expect(v.loop).toBe(true)
    expect(v.controls).toBe(true)
    expect(v.hasAttribute('playsinline')).toBe(true)
    const half = [...host.querySelectorAll('.fv-speed button')].find(b => b.textContent === '0.5×')
    act(() => { half.click() })
    expect(v.playbackRate).toBe(0.5)
    expect(host.querySelector('button[aria-label="Full screen"]')).not.toBeNull()
  })
  it('one kept on another phone says so and is never fetched', async () => {
    useStore.setState({ user: { id: 'u1' }, config: { media: { ...CAPS, sets: true } } })
    const host = render(<FormVideoPlayer m={video(2, { local: true })} />)
    await settle()
    expect(host.querySelector('video')).toBeNull()
    expect(host.textContent).toContain('On the phone that filmed it')
  })
})

describe('Your form videos', () => {
  const saved = (id, d, n, w) => ({ id, d, start: Date.parse(d + 'T08:00:00Z'), end: Date.parse(d + 'T09:00:00Z'), name: 'Legs', prs: [], entries: [{ id: '0043', target: { sets: 1, reps: 5 }, sets: [{ w, r: 5, done: true, media: [video(n)] }] }] })
  beforeEach(() => {
    useStore.setState({ S: { ...S(), active: null, workouts: [saved('w1', '2026-08-01', 1, 80), saved('w2', '2026-09-01', 2, 90), saved('w3', '2026-10-01', 3, 100)] } })
  })
  it('lists the exercise\'s videos newest first and plays one in a sheet, with Remove', async () => {
    const host = render(<FormVideosSection exId="0043" />)
    expect(host.querySelector('h4').textContent).toBe('Your form videos')
    const tiles = [...host.querySelectorAll('.fv-tile')]
    const sets = tiles.map(t => t.querySelector('.fv-set').textContent)
    expect(sets[0]).toContain('100')
    expect(sets[1]).toContain('90')
    expect(sets[2]).toContain('80')
    act(() => { tiles[0].click() })
    const sheet = renderTop()
    expect(sheet.querySelector('.fv-player')).not.toBeNull()
    act(() => { sheet.querySelector('button[aria-label="Remove video"]').click() })
    const remove = [...sheet.querySelectorAll('.fv-ask button')].find(b => b.textContent === 'Remove')
    act(() => { remove.click() })
    expect(formVideosFor(S(), '0043').map(x => x.d)).toEqual(['2026-09-01', '2026-08-01'])
    expect(S().workouts.find(w => w.id === 'w3')._ts).toBeGreaterThan(0)
  })
  it('compares two dates: the newest with the oldest to start, both muted and in step', async () => {
    const host = render(<FormVideosSection exId="0043" />)
    act(() => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Compare two dates').click() })
    const picked = [...host.querySelectorAll('.fv-tile')].map(t => t.getAttribute('aria-pressed'))
    expect(picked).toEqual(['true', 'false', 'true'])
    act(() => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Compare').click() })
    const sheet = renderTop()
    expect([...sheet.querySelectorAll('figcaption b')].map(b => b.textContent)).toHaveLength(2)
    expect(sheet.querySelector('button[aria-label="Restart both"]')).not.toBeNull()
    expect(sheet.querySelector('button[aria-label="Pause both"]')).not.toBeNull()
  })
  it('shows nothing for an exercise without videos', () => {
    const host = render(<FormVideosSection exId="0025" />)
    expect(host.innerHTML).toBe('')
  })
  it('the compare view renders a pair it is handed', () => {
    const items = formVideosFor(S(), '0043')
    const host = render(<CompareVideos pair={[items[0], items[2]]} exId="0043" />)
    expect(host.querySelectorAll('.fv-side')).toHaveLength(2)
  })

  describe('two on-device press reviews', () => {
    const user = { id: 'me', buddyVideoPilot: true }
    const button = (host, name) => [...host.querySelectorAll('button')].find(b => b.textContent === name)
    const ok = (...reps) => ({ status: 'ok', reps, frames: [{ seconds: 0, landmarks: [] }] })
    const rep = (start, peak, end) => ({ start, peak, end })
    const recent = ok(rep(0, 0.5, 1.5), rep(2, 3, 4), rep(4, 4.5, 5))
    const previous = ok(rep(0.5, 1, 3))
    beforeEach(async () => {
      vi.stubEnv('VITE_BUDBOOST_VIDEO_PILOT', '1')
      review.mockReset()
      const workouts = S().workouts.map(w => {
        const entry = w.entries[0]
        const row = entry.sets[0]
        return { ...w, entries: [{ ...entry, id: '0405', sets: [{ ...row, media: [{ ...row.media[0], local: true }] }] }] }
      })
      useStore.setState({ user, S: { ...S(), workouts } })
      for (const n of [1, 3]) await media.put(hex(n), new Blob(['clip']), { mime: 'video/mp4' })
    })
    afterEach(() => vi.unstubAllEnvs())
    async function show(second = 2) {
      const items = formVideosFor(S(), '0405')
      const host = render(<CompareVideos pair={[items[0], items[second]]} exId="0405" />)
      await settle()
      return host
    }
    async function start(host) {
      const trigger = button(host, 'Compare with Buddy')
      expect(trigger.disabled).toBe(true)
      act(() => host.querySelector('input[type=checkbox]').click())
      await act(async () => trigger.click())
    }
    it('shows the half-speed control with a decimal comma in Brazilian Portuguese', async () => {
      _setLangState('pt-BR', null, null, null)
      const host = await show()
      expect(button(host, '0,5×')).toBeDefined()
      expect(button(host, 'Comparar com o Buddy').disabled).toBe(true)
    })
    it('requires two available recordings and an active invitation, and never analyzes automatically', async () => {
      const missing = await show(1)
      expect(missing.textContent).toContain('On the phone that filmed it')
      expect(missing.querySelector('.fv-buddy')).toBeNull()
      useStore.setState({ user: { id: 'me' } })
      const ordinary = await show()
      expect(ordinary.querySelectorAll('video')).toHaveLength(2)
      expect(ordinary.querySelector('.fv-buddy')).toBeNull()
      act(() => useStore.setState({ user }))
      expect(button(ordinary, 'Compare with Buddy').disabled).toBe(true)
      expect(review).not.toHaveBeenCalled()
    })
    it('needs two distinct clips and workouts for tempo, keeping ordinary comparison available', async () => {
      const copy = structuredClone(S().workouts[2].entries[0].sets[0])
      const workouts = structuredClone(S().workouts)
      workouts[0].entries[0].sets[0] = copy
      useStore.setState({ S: { ...S(), workouts } })
      const host = await show()
      expect(host.querySelectorAll('video')).toHaveLength(2)
      expect(host.textContent).toContain('different videos')
      expect(button(host, 'Compare with Buddy')).toBeUndefined()
      const next = structuredClone(workouts)
      next[2].entries[0].sets.push({ ...copy, media: [video(1, { local: true })] })
      act(() => useStore.setState({ S: { ...S(), workouts: next } }))
      expect((await show(1)).textContent).toContain('two workouts')
    })
    it('reviews in order, shows medians and replays the selected intervals at half speed without updating the workout', async () => {
      const host = await show()
      const original = structuredClone(S())
      const players = [...host.querySelectorAll('video')]
      for (const v of players) {
        Object.defineProperties(v, { readyState: { value: 4 }, duration: { value: 6 }, seeking: { value: false } })
        v.play = vi.fn().mockResolvedValue()
        v.pause = vi.fn()
      }
      let resolve
      review.mockImplementationOnce((_url, _signal, progress) => {
        progress(0.5)
        return new Promise(done => { resolve = done })
      }).mockResolvedValueOnce(previous)
      await start(host)
      expect(review).toHaveBeenCalledTimes(1)
      expect(host.querySelector('progress').value).toBe(0.5)
      expect(host.querySelector('[aria-label="Play both"]').disabled).toBe(true)
      await act(async () => resolve(recent))
      expect(review).toHaveBeenCalledTimes(2)
      expect(host.textContent).toContain('1 s less')
      expect([...host.querySelectorAll('tbody tr')].map(row => row.textContent))
        .toEqual(['Reps31', 'Up0.5 s0.5 s', 'Down1 s2 s', 'Full rep1.5 s2.5 s', 'Range1 s–'])
      const select = host.querySelector('select')
      act(() => { select.value = '1'; select.dispatchEvent(new Event('change', { bubbles: true })) })
      act(() => button(host, '0.5×').click())
      act(() => button(host, 'Replay together').click())
      expect(players.map(v => v.currentTime)).toEqual([2, 0.5])
      expect(players.every(v => !v.loop && v.playbackRate === 0.5 && v.play.mock.calls.length)).toBe(true)
      act(() => {
        players[0].currentTime = 4
        players[1].currentTime = 3
        players.forEach(v => v.dispatchEvent(new Event('timeupdate')))
      })
      expect(players.every(v => v.loop)).toBe(true)
      expect(host.querySelector('[aria-label="Play both"]')).not.toBeNull()
      act(() => host.querySelector('[aria-label="Restart both"]').click())
      expect(players.every(v => v.currentTime === 0)).toBe(true)
      expect(host.querySelector('[aria-label="Pause both"]')).not.toBeNull()
      act(() => button(host, 'Show points on both videos').click())
      expect(button(host, 'Show points on both videos').getAttribute('aria-pressed')).toBe('true')
      act(() => button(host, 'Clear review').click())
      expect(host.querySelector('table,select,.fv-stage svg')).toBeNull()
      expect(S()).toEqual(original)
    })
    it.each(['cancel', 'revoke', 'switch', 'remove'])('aborts the second review on %s and ignores a late result', async action => {
      const host = await show()
      let resolve
      review.mockResolvedValueOnce(recent).mockImplementationOnce(() => new Promise(done => { resolve = done }))
      await start(host)
      expect(host.textContent).toContain('2/2')
      expect(host.querySelector('table')).toBeNull()
      act(() => {
        if (action === 'cancel') button(host, 'Cancel').click()
        if (action === 'revoke') useStore.setState({ user: { id: 'me' } })
        if (action === 'switch') useStore.setState({ user: { ...user, id: 'other' } })
        if (action === 'remove') useStore.setState({ S: { ...S(), workouts: S().workouts.slice(1) } })
      })
      expect(review.mock.calls[1][1].aborted).toBe(true)
      await act(async () => resolve(previous))
      expect(host.querySelector('table,progress')).toBeNull()
      if (action === 'switch' || action === 'remove') expect(host.querySelector('video')).toBeNull()
      else expect(host.querySelector('.fv-bar button').disabled).toBe(false)
    })
    it('attributes an inconclusive review to the right set and never displays partial results', async () => {
      const host = await show()
      review.mockResolvedValueOnce(recent).mockResolvedValueOnce({ status: 'inconclusive', reason: 'angle' })
      await start(host)
      expect(host.querySelector('[role=status]').textContent).toContain('Previous · Place the camera')
      expect(host.querySelector('table,select')).toBeNull()
      review.mockRejectedValueOnce(new Error('sensitive text'))
      await act(async () => button(host, 'Compare with Buddy').click())
      expect(review).toHaveBeenCalledTimes(3)
      expect(host.textContent).toContain('Recent · Buddy could not')
      expect(host.textContent).not.toContain('sensitive')
    })
  })
})
