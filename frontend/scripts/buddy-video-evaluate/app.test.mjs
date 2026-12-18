// @vitest-environment happy-dom
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { reviewPress } from '../../src/lib/buddy-video.js'
import { evaluateBuddyVideo } from './benchmark.mjs'

vi.mock('../../src/lib/buddy-video.js', () => ({ reviewPress: vi.fn() }))

const el = id => document.getElementById(id)
const video = n => new File(['clip-' + n], n + '.mp4')
const ok = { status: 'ok', reps: [{ start: 0, peak: 0.5, end: 1 }] }
const rejected = reason => ({ status: 'reject', reason })
const skipped = reason => ({ status: 'inconclusive', reason, issue: { start: 0, end: 1 } })
function reference(n, annotation = ok, legacy = false) {
  const sample = { caseNumber: n, durationSeconds: 4, reference: annotation }
  if (!legacy) sample.videoSha256 = createHash('sha256').update('clip-' + n).digest('hex')
  return new File([JSON.stringify({ exerciseId: '0405', samples: [sample] })], 'private.json')
}

function select(id, files) {
  const batch = new DataTransfer()
  for (const file of files) batch.items.add(file)
  el(id).files = batch.files
  el(id).dispatchEvent(new Event('change'))
}

async function review(refs, predictions) {
  select('references', refs)
  select('videos', refs.map((_, i) => video(i + 1)))
  for (const prediction of predictions) {
    reviewPress.mockImplementationOnce(async (_url, _signal, _update, metadata) => {
      metadata(4)
      return prediction
    })
  }
  el('run').click()
  await vi.waitFor(() => expect(el('results').hidden).toBe(false))
}

let create, release
beforeAll(async () => {
  const html = readFileSync(resolve(import.meta.dirname, 'index.html'), 'utf8')
  document.body.innerHTML = html.split('<body>')[1].split('</body>')[0]
  vi.stubGlobal('crypto', webcrypto)
  create = vi.spyOn(URL, 'createObjectURL').mockImplementation(file => file instanceof File ? 'blob:clip' : 'blob:report')
  release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  await import('./app.js')
})

afterEach(() => {
  el('clear').click()
  vi.clearAllMocks()
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

it('distinguishes reasons, displays timing and keeps the signature and legacy status out of the CLI download', async () => {
  const prediction = { status: 'ok', reps: [{ start: 0, peak: 0.625, end: 1.125 }, { start: 2, peak: 2.5, end: 3 }] }
  await review([reference(1, ok, true), reference(2), reference(3, rejected('occlusion')), reference(4, rejected('cut'))],
    [prediction, skipped('multiple'), skipped('visibility'), skipped('angle')])
  expect(el('verification').textContent).toContain('o caso 1.')
  expect(el('within').textContent).toBe('50%')
  expect(el('precision').textContent).toBe('50%')
  expect(el('coverage').textContent).toBe('50%')
  expect(el('evaluable-reasons').textContent).toContain('Mais de uma pessoa (1)')
  expect(el('reason-rows').textContent).toContain('Baixa visibilidade (1)')
  expect(el('reason-rows').textContent).toContain('Ângulo da câmera (1)')
  expect(el('reason-match').textContent).toContain('1 de 2 recusas (50%)')
  expect(el('up').textContent).toBe('0,125 s')
  expect(el('down').textContent).toBe('0 s')
  expect(el('total').textContent).toBe('0,125 s')
  const data = await create.mock.calls.at(-1)[0].text()
  expect(data + document.body.textContent).not.toMatch(/private\.json|videoSha256|[a-f0-9]{64}|legacyCases|issue/)
  expect(evaluateBuddyVideo(JSON.parse(data)).samples).toBe(4)

  select('videos', [video(1)])
  expect(release).toHaveBeenCalledWith('blob:report')
  expect(el('download').hasAttribute('href')).toBe(false)
  for (const field of ['verification', 'evaluable-reasons', 'reason-rows', 'reason-match', 'up', 'precision']) {
    expect(el(field).textContent).toBe('')
  }
})

it('distinguishes unavailable timing from zero, with a verified video and no legacy warning', async () => {
  await review([reference(1)], [skipped('cut')])
  expect(el('verification').textContent).toContain('Todos os vídeos correspondem')
  expect(el('evaluable-reasons').textContent).toContain('Corte na gravação (1)')
  expect(el('coverage').textContent).toBe('0%')
  expect(el('precision').textContent).toBe('Sem dados')
  expect(el('up').textContent).toBe('–')
  expect(el('reason-match').textContent).toBe('')
  expect(el('reasons').hidden).toBe(true)
})
