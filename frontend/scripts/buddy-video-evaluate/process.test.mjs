// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reviewPress } from '../../src/lib/buddy-video.js'
import { runReview } from './process.mjs'

vi.mock('../../src/lib/buddy-video.js', () => ({ reviewPress: vi.fn() }))

const rep = { start: 0, peak: 1, end: 2 }
const annotation = { status: 'ok', reps: [rep] }
const sample = (caseNumber, fields) => ({ caseNumber, durationSeconds: 3, reference: annotation, ...fields })
const json = (...samples) => new File([JSON.stringify({ exerciseId: '0405', samples })], 'local.json')
const clip = name => new File(['clip'], name + '.mp4', { type: 'video/mp4' })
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
  expect(progress).toHaveBeenCalledWith({ index: 2, total: 2, caseNumber: 7, fraction: 0.4 })
  expect(progress).toHaveBeenLastCalledWith({ index: 2, total: 2, caseNumber: 7, fraction: 1 })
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
