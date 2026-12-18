// @vitest-environment happy-dom
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _setLangState } from '../lib/i18n-core.js'
import { reviewPress } from '../lib/buddy-video.js'
import BuddyVideoReview from './BuddyVideoReview.jsx'
import { BuddyVideoCompare, usePairReview } from './BuddyVideoCompare.jsx'

vi.mock('../lib/buddy-video.js', () => ({ reviewPress: vi.fn() }))

function player(src) {
  return { current: Object.assign(new EventTarget(), {
    src, readyState: 4, duration: 6, currentTime: 4.5, pause: vi.fn(), play: vi.fn(), scrollIntoView: vi.fn(),
  }) }
}
function Pair({ refs }) {
  const [paused, setPaused] = useState(false)
  const review = usePairReview(refs, setPaused)
  return <>
    <button type="button" onClick={() => setPaused(false)} data-paused={paused}>Resume</button>
    <BuddyVideoCompare review={review} different />
  </>
}
const unclear = (reason, issue) => ({ status: 'inconclusive', reason, issue, reps: [] })
const ok = { status: 'ok', reps: [{ start: 0, peak: 1, end: 3.7 }], frames: [{ seconds: 1, landmarks: [] }] }
const lang = code => _setLangState(code, null, null, null)
let host, root, refs
const button = text => [...host.querySelectorAll('button')].find(b => b.textContent === text)
const click = text => act(async () => button(text).click())
const status = () => host.querySelector('[role=status]').textContent
async function single(pt = false) {
  lang(pt ? 'pt-BR' : 'en')
  act(() => root.render(<BuddyVideoReview player={refs[0]} url={refs[0].current.src} />))
  await click(pt ? 'Analisar repetições' : 'Analyze reps')
}
async function compare(pt = false) {
  lang(pt ? 'pt-BR' : 'en')
  act(() => root.render(<Pair refs={refs} />))
  act(() => host.querySelector('input[type=checkbox]').click())
  await click(pt ? 'Comparar com o Buddy' : 'Compare with Buddy')
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  refs = [player('blob:recent'), player('blob:previous')]
  reviewPress.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  lang('en')
})

describe.each([false, true])('capture guidance (Portuguese: %s)', pt => {
  it.each([
    ['multiple', 'Someone else may have appeared', 'Outra pessoa pode ter aparecido'],
    ['cut', 'video may have skipped', 'Pode ter havido um salto'],
    ['angle', 'in front of the bench', 'de frente para o banco'],
    ['visibility', 'out of view', 'fora de vista'],
    ['incomplete', 'could not follow the entire set', 'não conseguiu acompanhar toda a série'],
    ['duration', '60 seconds', '60 segundos'],
  ])('offers specific re-recording advice for %s without inventing a time', async (reason, en, br) => {
    reviewPress.mockResolvedValue(unclear(reason))
    await single(pt)
    expect(status()).toContain(pt ? 'Contagem inconclusiva' : 'Inconclusive count')
    expect(status()).toContain(pt ? br : en)
    expect(host.querySelector('.fv-reps, [aria-describedby]')).toBeNull()
  })

  it('describes the interval, pauses only on request and clears the finding', async () => {
    reviewPress.mockResolvedValue(unclear('cut', { start: 1.2, end: 1.6 }))
    await single(pt)
    const video = refs[0].current
    expect(video.currentTime).toBe(4.5)
    const jump = pt ? 'Pausar em 1,2 s' : 'Pause at 1.2 s'
    expect(status()).toContain(pt ? 'Trecho para conferir · 1,2–1,6 s' : 'Segment to check · 1.2–1.6 s')
    expect(button(jump).getAttribute('aria-describedby')).toBe(host.querySelector('[role=status]').id)
    video.pause.mockClear()
    await click(jump)
    expect(video.pause).toHaveBeenCalledOnce()
    expect(video.currentTime).toBe(1.2)
    expect(video.play).not.toHaveBeenCalled()
    expect(video.scrollIntoView).toHaveBeenCalledOnce()
    await click(pt ? 'Descartar análise' : 'Clear review')
    expect(host.querySelector('[role=status], [aria-describedby]')).toBeNull()
    expect(button(pt ? 'Analisar repetições' : 'Analyze reps')).toBeDefined()
  })

  it.each([0, 1])('locates a single affected instant on side %i, with no partial comparison', async side => {
    if (side) reviewPress.mockResolvedValueOnce(ok)
    reviewPress.mockResolvedValueOnce(unclear('multiple', { start: 0, end: 0 }))
    await compare(pt)
    const label = (pt ? ['Recente', 'Anterior'] : ['Recent', 'Previous'])[side]
    expect(status()).toContain(pt ? 'Comparação inconclusiva' : 'Inconclusive comparison')
    expect(status()).toContain(label + ' · ' + (pt ? 'Outra pessoa pode' : 'Someone else may'))
    expect(host.querySelector('table, select, .fv-reps')).toBeNull()
    expect(host.textContent).not.toMatch(/3[.,]7|0–0|Show points|Mostrar pontos|Replay together|Rever juntas/)
    expect(reviewPress).toHaveBeenCalledTimes(side + 1)
    expect(reviewPress.mock.calls[side][0]).toBe(refs[side].current.src)
    await click('Resume')
    await click(label + ' · ' + (pt ? 'Pausar em 0 s' : 'Pause at 0 s'))
    expect(host.querySelector('[data-paused]').dataset.paused).toBe('true')
    expect(refs[side].current.currentTime).toBe(0)
    expect(refs[side].current.scrollIntoView).toHaveBeenCalledOnce()
    expect(refs[1 - side].current.currentTime).toBe(4.5)
    expect(refs[1 - side].current.scrollIntoView).not.toHaveBeenCalled()
    await click(pt ? 'Descartar análise' : 'Clear review')
    expect(host.querySelector('[role=status], [aria-describedby], table')).toBeNull()
  })
})

describe('capture review lifecycle', () => {
  it('does not expose partial reps, unsupported reasons or an interval on failure', async () => {
    reviewPress.mockResolvedValue({ ...ok, ...unclear('private error', { start: 1, end: 2 }), reps: ok.reps })
    await single()
    expect(status()).toContain('Buddy could not start the review')
    expect(host.textContent).not.toMatch(/3\.7|private error|Pause at/)
    expect(host.querySelector('.fv-reps')).toBeNull()
  })

  it.each([
    [-1, 2], [1, NaN], [2, 1], [4, 7], ['1', 2], [6, 6],
  ])('does not offer a seek outside a valid interval (%s to %s)', async (start, end) => {
    reviewPress.mockResolvedValue(unclear('visibility', { start, end }))
    await single()
    expect(status()).toContain('out of view')
    expect(host.querySelector('[aria-describedby]')).toBeNull()
  })

  it('never queues a delayed seek when metadata is missing, even after discard', async () => {
    const video = refs[0].current
    video.readyState = 0
    reviewPress.mockResolvedValue(unclear('cut', { start: 1, end: 2 }))
    await single(true)
    await click('Pausar em 1 s')
    expect(host.querySelector('[role=alert]').textContent).toContain('Aguarde o carregamento')
    await click('Descartar análise')
    video.readyState = 4
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(4.5)
    expect(host.querySelector('[role=alert]')).toBeNull()
  })

  it.each(['src', 'element'])('refuses to seek a replacement %s, even when the old choice is still visible', async change => {
    reviewPress.mockResolvedValueOnce(ok).mockResolvedValueOnce(unclear('cut', { start: 1, end: 2 }))
    await compare()
    const original = refs[1].current
    if (change === 'src') original.src = 'blob:different'
    else refs[1].current = player(original.src).current
    await click('Previous · Pause at 1 s')
    expect(host.querySelector('[role=alert]').textContent).toContain('Could not show the segment')
    expect([original.currentTime, ...refs.map(r => r.current.currentTime)]).toEqual([4.5, 4.5, 4.5])
  })

  it('ignores a late progress update and finding after cancellation', async () => {
    let resolve
    reviewPress.mockImplementation(() => new Promise(done => { resolve = done }))
    await single()
    const [, signal, update] = reviewPress.mock.calls[0]
    await click('Cancel')
    expect(signal.aborted).toBe(true)
    await act(async () => {
      update(0.9)
      resolve(unclear('multiple', { start: 0, end: 1 }))
    })
    expect(host.querySelector('progress, [role=status], [aria-describedby]')).toBeNull()
    expect(button('Analyze reps')).toBeDefined()
  })

  it('drops both results when a source changes during the second analysis', async () => {
    let resolve
    reviewPress.mockResolvedValueOnce(ok).mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await compare()
    refs[0].current.src = 'blob:other'
    await act(async () => resolve(unclear('angle', { start: 1, end: 2 })))
    expect(host.querySelector('progress, [role=status], [aria-describedby], table')).toBeNull()
    expect(button('Compare with Buddy').disabled).toBe(false)
  })
})
