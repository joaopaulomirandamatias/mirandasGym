// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reviewPress } from '../../src/lib/buddy-video.js'
import { runReview } from './process.mjs'

vi.mock('../../src/lib/buddy-video.js', () => ({ reviewPress: vi.fn() }))

const rep = { start: 0, peak: 1, end: 2 }
const annotation = { status: 'ok', reps: [rep] }
const sample = (caseNumber, fields) => ({ caseNumber, durationSeconds: 3, reference: annotation, ...fields })
const json = (...samples) => new File([JSON.stringify({ exerciseId: '0405', samples })], 'local.json')
const clip = (name, bytes = 'clip-' + name) => new File([bytes], name + '.mp4', { type: 'video/mp4' })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const run = (refs, videos, progress = () => {}, signal = new AbortController().signal) =>
  runReview(refs, videos, signal, progress)
let urls, revoke
beforeEach(() => {
  urls = vi.spyOn(URL, 'createObjectURL').mockImplementation(file => 'blob:' + file.name)
  revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  reviewPress.mockReset().mockImplementation(async (_url, _signal, update, metadata) => {
    metadata(3)
    update(0.4)
    return { ...annotation, frames: [{ landmarks: [] }], reps: [{ ...rep, extra: 'private' }] }
  })
})
afterEach(() => vi.restoreAllMocks())

it('pairs by case, strips extra detector data and returns the CLI report', async () => {
  const progress = vi.fn()
  const result = await run([json(sample(2)), json(sample(7))], [clip('007'), clip(2)], progress)
  expect(reviewPress.mock.calls.map(c => c[0])).toEqual(['blob:2.mp4', 'blob:007.mp4'])
  expect(revoke.mock.calls).toEqual([['blob:2.mp4'], ['blob:007.mp4']])
  expect(result.input.samples).toEqual([2, 7].map(n => ({ ...sample(n), buddy: annotation })))
  expect(result.report.timing.matched).toBe(2)
  expect(result.legacyCases).toEqual([2, 7])
  expect(progress).toHaveBeenCalledWith({ index: 2, total: 2, caseNumber: 7, fraction: 0.4 })
  expect(progress).toHaveBeenLastCalledWith({ index: 2, total: 2, caseNumber: 7, fraction: 1 })
})

it('checks the exact video bytes and only identifies legacy cases locally', async () => {
  const bytes = new Uint8Array([0, 255, 127, 1, 2])
  const digest = sha256(bytes)
  const progress = vi.fn()
  const result = await run([json(sample(1, { videoSha256: digest })), json(sample(2))], [clip(2), clip('001', bytes)], progress)
  expect(result.legacyCases).toEqual([2])
  expect(result.input.samples).toEqual([1, 2].map(n => ({ ...sample(n), buddy: annotation })))
  expect(JSON.stringify([result, progress.mock.calls])).not.toContain(digest)
  expect(JSON.stringify([result.input, result.report])).not.toMatch(/videoSha256|legacyCases|frames|landmarks|issue/)
})

it('refuses a swapped video in the last pair before running the first inference', async () => {
  const digest = sha256('original')
  const review = run([json(sample(1)), json(sample(2, { videoSha256: digest }))], [clip(1), clip(2, 'switched')])
  await expect(review).rejects.toMatchObject({ name: 'ReviewError', message: expect.stringContaining('caso 2') })
  await expect(review).rejects.not.toThrow(digest)
  expect(urls).not.toHaveBeenCalled()
  expect(reviewPress).not.toHaveBeenCalled()
})

it('blocks identical clips under different numbers, including legacy cases', async () => {
  const files = [clip(1, 'same'), clip('002', 'same')]
  for (const extra of [{}, { videoSha256: sha256('same') }]) {
    await expect(run([json(sample(1)), json(sample(2, extra))], files)).rejects.toThrow(/mesmo vídeo/)
  }
  expect(reviewPress).not.toHaveBeenCalled()
})

it('accepts the size boundary and rejects oversize clips without reading or decoding', async () => {
  const video = clip(1)
  const read = vi.spyOn(video, 'arrayBuffer')
  const size = vi.spyOn(video, 'size', 'get')
  size.mockReturnValue(128 * 1024 * 1024 + 1)
  await expect(run([json(sample(1))], [video])).rejects.toThrow(/128 MiB/)
  expect(read).not.toHaveBeenCalled()
  expect(reviewPress).not.toHaveBeenCalled()
  size.mockReturnValue(128 * 1024 * 1024)
  await expect(run([json(sample(1))], [video])).resolves.toMatchObject({ legacyCases: [1] })
})

it('fails closed without exposing a local read failure', async () => {
  const video = clip(1)
  vi.spyOn(video, 'arrayBuffer').mockRejectedValue(new Error('private source'))
  await expect(run([json(sample(1))], [video])).rejects.toMatchObject({
    name: 'ReviewError', message: expect.not.stringContaining('private source'),
  })
  expect(reviewPress).not.toHaveBeenCalled()
})

it('finishes the cancelled read before the next batch reads any bytes', async () => {
  const first = clip(1)
  const second = clip(2)
  const controller = new AbortController()
  let release
  const held = new Promise(resolve => { release = resolve })
  const slow = vi.spyOn(first, 'arrayBuffer').mockReturnValue(held)
  const next = vi.spyOn(second, 'arrayBuffer')
  const old = run([json(sample(1))], [first], () => {}, controller.signal)
  await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce())
  controller.abort()
  const retry = run([json(sample(2))], [second])
  await new Promise(resolve => setImmediate(resolve))
  expect(next).not.toHaveBeenCalled()
  release(new ArrayBuffer(1))
  await expect(old).rejects.toMatchObject({ name: 'AbortError' })
  await expect(retry).resolves.toMatchObject({ legacyCases: [2] })
  expect(next).toHaveBeenCalledOnce()
  expect(reviewPress).toHaveBeenCalledOnce()
})

it.each(['multiple', 'cut'])('retains %s without serializing the issue interval', async reason => {
  reviewPress.mockImplementationOnce(async (_url, _signal, _update, metadata) => {
    metadata(3)
    return { status: 'inconclusive', reason, issue: { start: 1, end: 2 }, frames: [{ landmarks: [] }] }
  })
  const result = await run([json(sample(1))], [clip(1)])
  expect(result.input.samples[0].buddy).toEqual({ status: 'inconclusive', reason, reps: [] })
  expect(result.report.evaluable.buddyReasons).toEqual({ [reason]: 1 })
  expect(JSON.stringify(result)).not.toMatch(/landmarks|issue|frames/)
})

it.each([
  [[], []],
  [[json(sample(1))], []],
  [[json(sample(1)), json(sample(1))], [clip(1), clip(2)]],
  [[json(sample(1)), json(sample(2))], [clip(1), clip('001')]],
  [[json(sample(1))], [clip('nome-privado')]],
  [[json(sample(1))], [clip(2)]],
  [[json(sample(1), sample(2))], [clip(1)]],
  [[json(sample(1, { buddy: annotation }))], [clip(1)]],
  [[json(sample(1, { videoSha256: 'NOT-A-HASH' }))], [clip(1)]],
  [[json(sample(1, { notes: 'nome-privado' }))], [clip(1)]],
  [[json(sample(1, { reference: { ...annotation, reps: [{ ...rep, id: 'nome-privado' }] } }))], [clip(1)]],
  [[new File(['nome-privado'], 'nome-privado.json')], [clip(1)]],
  [[new File(['x'.repeat(131073)], 'nome-privado.json')], [clip(1)]],
])('rejects unpaired or invalid references before opening any clip %#', async (refs, clips) => {
  await expect(run(refs, clips)).rejects.toMatchObject({ name: 'ReviewError', message: expect.not.stringContaining('nome-privado') })
  expect(urls).not.toHaveBeenCalled()
  expect(reviewPress).not.toHaveBeenCalled()
})

it('distinguishes a valid long clip rejection from a missing or mismatched duration', async () => {
  const data = sample(1, { durationSeconds: 61, reference: { status: 'reject', reason: 'duration' } })
  const skipped = { status: 'inconclusive', reason: 'duration', reps: [] }
  reviewPress.mockImplementationOnce(async (_url, _signal, _update, metadata) => { metadata(61); return skipped })
  const result = await run([json(data)], [clip(1)])
  expect(result.report.expectedRejections.correct).toBe(1)
  reviewPress.mockResolvedValueOnce(skipped)
  await expect(run([json(data)], [clip(1)])).rejects.toThrow(/duração/)
  await expect(run([json(data)], [clip(1)])).rejects.toThrow(/difere/)
  expect(revoke).toHaveBeenCalledTimes(3)
})

it('never recategorizes a decoding failure as an inconclusive sample', async () => {
  reviewPress.mockRejectedValueOnce(new Error('private source'))
  await expect(run([json(sample(1)), json(sample(2))], [clip(1), clip(2)])).rejects.toMatchObject({
    name: 'ReviewError', message: expect.not.stringContaining('private source'),
  })
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(reviewPress).toHaveBeenCalledTimes(1)
})

it('releases the active URL and never starts the next case after cancellation', async () => {
  const controller = new AbortController()
  const progress = ({ fraction }) => { if (fraction > 0) controller.abort() }
  await expect(run([json(sample(1)), json(sample(2))], [clip(1), clip(2)], progress, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(reviewPress).toHaveBeenCalledTimes(1)
})
