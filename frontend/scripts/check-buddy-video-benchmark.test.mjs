import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { evaluateBuddyVideo } from './check-buddy-video-benchmark.mjs'
import { readReference } from './buddy-video-evaluate/benchmark.mjs'

const rep = start => ({ start, peak: start + 1, end: start + 2 })
const ok = (...reps) => ({ status: 'ok', reps })
const reject = reason => ({ status: 'reject', reason })
const skipped = { status: 'inconclusive', reason: 'visibility', reps: [] }
const clip = (caseNumber, reference, buddy) => ({ caseNumber, durationSeconds: 12, reference, buddy })
const measure = (...samples) => evaluateBuddyVideo({ exerciseId: '0405', samples })

describe('Buddy video · anonymous 0405 benchmark', () => {
  it('accepts a strict SHA-256 only in individual references and still reads legacy files', () => {
    const reference = { caseNumber: 1, durationSeconds: 5, reference: ok(rep(1)) }
    const read = sample => readReference({ exerciseId: '0405', samples: [sample] })
    const hash = '0a'.repeat(32)
    expect(read(reference)).toEqual(reference)
    expect(read({ ...reference, videoSha256: hash })).toEqual({ ...reference, videoSha256: hash })
    for (const invalid of [undefined, null, [hash], 42, '', hash.toUpperCase(), hash.slice(1), hash + '0', hash + '\n', 'z'.repeat(64)]) {
      expect(read({ ...reference, videoSha256: invalid })).toBeNull()
    }
    expect(() => measure({ ...reference, buddy: skipped, videoSha256: hash })).toThrow(/Amostra 1/)
  })

  it('includes all evaluable clips in the count target, including inconclusive single-rep clips', () => {
    const clips = Array.from({ length: 9 }, (_, i) => clip(i + 1, ok(rep(0), rep(3)), ok(rep(3))))
    const report = measure(...clips, clip(10, ok(rep(5)), skipped))
    expect(report.evaluable).toEqual({
      total: 10, inconclusive: 1, withinOne: 9, withinOneRate: 0.9, targetRate: 0.9,
      inconclusiveRate: 0.1, buddyReasons: { visibility: 1 },
    })
    expect(report.expectedRejections.falseAcceptRate).toBeNull()
    expect(report.timing).toMatchObject({
      referenceReps: 19, predictedReps: 9, matched: 9, coverage: 9 / 19, precision: 1, missed: 10, extra: 0,
    })
    expect(measure(clip(1, ok(rep(0)), ok(rep(0), rep(2), rep(4)))).evaluable.withinOneRate).toBe(0)
  })

  it('separates correct rejections from false accepts and excludes both from count and timing', () => {
    const report = measure(clip(1, reject('cut'), skipped), clip(2, reject('occlusion'), ok(rep(0))),
      { ...clip(3, reject('duration'), { status: 'inconclusive', reason: 'duration' }), durationSeconds: 90 })
    expect(report.expectedRejections).toEqual({
      total: 3, correct: 2, falseAccepts: 1, falseAcceptRate: 1 / 3,
      correctReasons: 1, reasonMatchRate: 0.5,
      buddyReasons: { cut: { visibility: 1 }, duration: { duration: 1 } },
      byReason: {
        cut: { total: 1, falseAccepts: 0 },
        occlusion: { total: 1, falseAccepts: 1 },
        duration: { total: 1, falseAccepts: 0 },
      },
    })
    expect(report.evaluable.withinOneRate).toBeNull()
    expect(report.timing).toEqual({
      referenceReps: 0, predictedReps: 0, matched: 0, missed: 0, extra: 0, coverage: null, precision: null,
      meanAbsoluteErrorSeconds: null, meanAbsoluteDurationErrorSeconds: null,
    })
  })

  it('separates refusals on evaluable clips from the reasons on excluded clips', () => {
    const skip = reason => ({ status: 'inconclusive', reason })
    const report = measure(
      clip(1, ok(rep(0)), skip('multiple')), clip(2, ok(rep(0)), skip('cut')),
      clip(3, reject('multiple'), skip('cut')), clip(4, reject('multiple'), skip('multiple')),
      clip(5, reject('cut'), skip('cut')), clip(6, reject('occlusion'), skip('visibility')),
      clip(7, reject('angle'), ok(rep(1))),
    )
    expect(report.evaluable).toMatchObject({ inconclusiveRate: 1, buddyReasons: { multiple: 1, cut: 1 } })
    expect(report.expectedRejections).toMatchObject({
      total: 5, correct: 4, correctReasons: 3, reasonMatchRate: 3 / 4, falseAccepts: 1,
      buddyReasons: { multiple: { cut: 1, multiple: 1 }, cut: { cut: 1 }, occlusion: { visibility: 1 } },
    })
    expect(report.timing).toMatchObject({ coverage: 0, precision: null, missed: 2, extra: 0 })
    expect(measure(clip(1, reject('cut'), ok(rep(1)))).expectedRejections.reasonMatchRate).toBeNull()
  })

  it('distinguishes extra detections from missing ones, and a time shift from a change in duration', () => {
    const report = measure(clip(1, ok(rep(1)), ok(rep(1.25), rep(6))))
    expect(report.timing).toMatchObject({
      coverage: 1, precision: 0.5, extra: 1, missed: 0,
      meanAbsoluteErrorSeconds: { start: 0.25, peak: 0.25, end: 0.25 },
      meanAbsoluteDurationErrorSeconds: { up: 0, down: 0, total: 0 },
    })
  })

  it('aligns by time despite missed and extra reps and measures each phase on matched pairs only', () => {
    const report = measure(clip(1, ok(rep(0), rep(3), rep(7)), ok(
      { start: 3.25, peak: 4.5, end: 5 }, { start: 5, peak: 5.5, end: 6 },
      { start: 6.75, peak: 7.75, end: 9.5 })))
    expect(report.timing).toEqual({
      referenceReps: 3, predictedReps: 3, matched: 2, missed: 1, extra: 1, coverage: 2 / 3, precision: 2 / 3,
      meanAbsoluteDurationErrorSeconds: { up: 0.125, down: 0.625, total: 0.5 },
      meanAbsoluteErrorSeconds: { start: 0.25, peak: 0.375, end: 0.25 },
    })
  })

  it('does not compare times across clips, on incidental overlap or when a peak falls outside', () => {
    const report = measure(clip(1, ok(rep(0)), ok(rep(3))), clip(2, ok(rep(3)), ok(rep(0))),
      clip(3, ok(rep(0)), ok({ start: 0, peak: 1, end: 6 })),
      clip(4, ok(rep(0)), ok({ start: 0.25, peak: 2.1, end: 2.25 })))
    expect(report.evaluable.withinOneRate).toBe(1)
    expect(report.timing.coverage).toBe(0)
    expect(report.timing.precision).toBe(0)
    expect(report.timing.meanAbsoluteErrorSeconds).toBeNull()
    expect(report.timing.meanAbsoluteDurationErrorSeconds).toBeNull()
  })

  it('rejects empty samples, other variants, duplicate case numbers and inconsistent times or status', () => {
    const sample = clip(1, ok(rep(0)), ok(rep(0)))
    expect(() => measure()).toThrow()
    expect(() => evaluateBuddyVideo({ exerciseId: '0274', samples: [sample] })).toThrow()
    expect(() => measure(sample, sample)).toThrow()
    for (const invalid of [
      null, { ...sample, caseNumber: 'name' }, { ...sample, durationSeconds: 0 }, { ...sample, durationSeconds: 72 },
      { ...sample, reference: reject('duration') }, { ...sample, reference: reject('anything') },
      { ...sample, reference: ok(rep(2), rep(3)) }, { ...sample, reference: ok(rep(3), rep(0)) },
      { ...sample, buddy: ok() }, { ...sample, buddy: ok(rep(11)) }, { ...sample, buddy: ok(rep(-1)) },
      { ...sample, buddy: ok({ start: 0, peak: 1, end: 1 }) }, { ...sample, buddy: ok(rep(NaN)) },
      { ...sample, buddy: { ...skipped, reps: [rep(0)] } }, { ...sample, buddy: { ...skipped, reason: 'unknown' } },
      { ...sample, buddy: ok({ ...rep(0), photo: true }) }, { ...sample, email: 'private' },
      { ...sample, buddy: { ...skipped, issue: { start: 0, end: 1 } } },
      { ...sample, buddy: { ...skipped, reason: 'occlusion' } },
      { ...sample, reference: reject('visibility') },
    ]) expect(() => measure(invalid)).toThrow(/Amostra 1/)
  })

  it('emits aggregate JSON and never prints input values or paths on invalid files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-video-benchmark-'))
    const path = join(dir, 'private.json')
    const script = fileURLToPath(new URL('./check-buddy-video-benchmark.mjs', import.meta.url))
    const run = () => spawnSync(process.execPath, [script, path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      for (const content of [null, '{"private"', '{"exerciseId":"0405","samples":[{"private":"name"}]}']) {
        if (content) writeFileSync(path, content)
        const result = run()
        expect(result.status).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).not.toContain('private')
      }
      const digest = 'ff'.repeat(32)
      const sample = clip(987654, ok(rep(1)), skipped)
      writeFileSync(path, JSON.stringify({ exerciseId: '0405', samples: [{ ...sample, videoSha256: digest }] }))
      const invalid = run()
      expect(invalid.status).toBe(1)
      expect(invalid.stdout + invalid.stderr).not.toContain(digest)
      writeFileSync(path, JSON.stringify({ exerciseId: '0405', samples: [sample] }))
      const result = run()
      expect(result.status).toBe(0)
      expect(result.stdout).not.toContain('987654')
      expect(JSON.parse(result.stdout).evaluable.withinOneRate).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
