import { describe, expect, it } from 'vitest'
import { analyzePress } from './buddy-video-reps.js'
import { compareTempo, setTempo } from './buddy-video-tempo.js'

const rep = (start, peak, end) => ({ start, peak, end })
const recent = [rep(0, 1, 1.5), rep(1.5, 2.5, 3), rep(6, 7, 7.5)]
const previous = [rep(0, 0.5, 2), rep(2, 2.5, 3), rep(8, 9.5, 10.5)]

describe('Buddy · press tempo', () => {
  it('accepts consecutive cycles from the detector, including a 250 ms ascent', () => {
    const point = (x, y) => ({ x, y, score: 0.9 })
    const frames = [0, 0, 0.5, 1, 1, 0.5, 0, 0, 0.5, 1, 1, 0.5, 0, 0].map((lift, i) => {
      const elbow = 0.5 - lift / 8
      const landmarks = [
        point(0.5, 0.3), null, null, null, null,
        point(0.6, 0.5), point(0.4, 0.5), point(0.7, elbow), point(0.3, elbow),
        point(0.7, elbow - 0.125), point(0.3, elbow - 0.125), point(0.6, 0.8), point(0.4, 0.8),
      ]
      return { seconds: i / 8, landmarks }
    })
    const { reps } = analyzePress(frames)
    expect(reps).toEqual([rep(0.125, 0.375, 0.75), rep(0.875, 1.125, 1.5)])
    expect(setTempo(reps)).toEqual({ count: 2, up: 0.25, down: 0.375, total: 0.625, spread: null })
  })

  it('takes three independent numeric medians, counting a long hold and excluding rest', () => {
    const reps = [rep(0, 0.5, 11), rep(15, 16, 16.5), rep(18, 20, 21)]
    expect(setTempo(reps)).toEqual({ count: 3, up: 1, down: 1, total: 3, spread: 9.5 })
  })

  it('averages the middle values without rounding, reordering input or returning extra fields', () => {
    const reps = Object.freeze([
      Object.freeze({ ...rep(0, 0.625, 1.375), landmarks: [] }),
      Object.freeze(rep(1.375, 1.78125, 2.09375)),
    ])
    expect(setTempo(reps)).toEqual({ count: 2, up: 0.515625, down: 0.53125, total: 1.046875, spread: null })
  })

  it('accepts touching cycles and both limits of the clip clock, including its 100 ms tolerance', () => {
    expect(setTempo([rep(0, 0.25, 0.5), rep(0.5, 0.75, 1), rep(59.6, 59.85, 60.1)]))
      .toEqual({ count: 3, up: 0.25, down: 0.25, total: 0.5, spread: 0 })
    expect(setTempo([rep(0, 30, 60)])).toEqual({ count: 1, up: 30, down: 30, total: 60, spread: null })
    expect(setTempo([rep(0, 30, 60.10001)])).toBeNull()
  })

  it('requires a nonempty array of complete cycles in video order', () => {
    for (const input of [undefined, null, {}, '1', [], Array(1), [rep(-1, 0, 1)], [...recent].reverse()]) {
      expect(setTempo(input)).toBeNull()
    }
  })

  it.each([
    ['missing repetition', null],
    ['missing timestamp', { start: 2, end: 3 }],
    ['coerced timestamp', rep(2, '2.5', 3)],
    ['invalid clock', rep(NaN, 2.5, 3)],
    ['infinite peak', rep(2, Infinity, 3)],
    ['infinite end', rep(2, 2.5, Infinity)],
    ['short ascent', rep(2, 2.2499, 3)],
    ['short descent', rep(2, 2.7501, 3)],
    ['reversed cycle', rep(3, 2.5, 2)],
    ['overlap with earlier cycle', rep(1.999, 2.5, 3)],
    ['overlap with later cycle', rep(2, 2.5, 3.001)],
  ])('rejects the entire series on %s', (_, invalid) => {
    expect(setTempo([rep(0, 1, 2), invalid, rep(3, 4, 5)])).toBeNull()
  })
})

describe('Buddy · comparing press tempo', () => {
  it('subtracts previous from recent and distinguishes zero spread from a missing value', () => {
    expect(compareTempo(recent, previous)).toEqual({
      recent: { count: 3, up: 1, down: 0.5, total: 1.5, spread: 0 },
      previous: { count: 3, up: 0.5, down: 1, total: 2, spread: 1.5 },
      delta: { up: 0.5, down: -0.5, total: -0.5, spread: -1.5 },
    })
  })

  it('keeps the phase differences with different counts and omits unavailable spread on either side', () => {
    const single = [rep(0, 1.000125, 1.5)]
    const forward = compareTempo(single, recent)
    expect(forward.recent.count).toBe(1)
    expect(forward.delta.up).toBeCloseTo(0.000125, 10)
    expect(forward.delta.down).toBeCloseTo(-0.000125, 10)
    expect(forward.delta.total).toBe(0)
    expect(forward.delta.spread).toBeNull()
    expect(compareTempo(recent, single).delta.spread).toBeNull()
  })

  it('returns no comparison if either input is unavailable or inconsistent', () => {
    for (const invalid of [[], null, [...recent, rep(7, 8, 9)]]) {
      expect(compareTempo(invalid, previous)).toBeNull()
      expect(compareTempo(recent, invalid)).toBeNull()
    }
  })
})
