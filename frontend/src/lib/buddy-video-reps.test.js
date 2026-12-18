import { describe, expect, it } from 'vitest'
import { analyzePress } from './buddy-video-reps.js'

// A 10 Hz frontal recording. The elbow rises from just below the shoulder
// to one forearm above it, then returns. Use the video clock, not frame indices.
const cycle = [0, 0, 0.35, 0.62, 0.9, 1, 0.9, 0.62, 0.35, 0, 0]
function pose(left, right = left) {
  const landmarks = Array(17)
  landmarks[0] = { x: 0.5, y: 0.4, score: 0.8 }
  for (const [side, lift] of [left, right].entries()) {
    const direction = side === 0 ? 1 : -1
    const x = 0.5 + direction * (0.23 - 0.12 * lift)
    const y = 0.55 - lift * 0.18
    landmarks[5 + side] = { x: 0.5 + direction * 0.1, y: 0.52, score: 0.8 }
    landmarks[7 + side] = { x, y, score: 0.8 }
    landmarks[9 + side] = { x, y: y - 0.15, score: 0.6 }
    landmarks[11 + side] = { x: 0.5 + direction * 0.08, y: 0.75, score: 0.8 }
  }
  return landmarks
}

const recording = (levels = cycle) => levels.map((lift, index) => ({ seconds: index / 10, landmarks: pose(lift) }))

describe('Buddy · frontal seated dumbbell press', () => {
  it('times each complete repetition and excludes rest between sets', () => {
    const frames = recording([...cycle, 0, 0, ...cycle])
    expect(analyzePress(frames)).toEqual({
      status: 'ok',
      reps: [{ start: 0.1, peak: 0.5, end: 0.9 }, { start: 1.4, peak: 1.8, end: 2.2 }],
    })
  })

  it('handles a mirrored image, variable frame rate and a hold at the top', () => {
    const frames = recording([...cycle.slice(0, 6), 1, 1, ...cycle.slice(6)])
    for (const frame of frames) {
      frame.landmarks.forEach(point => { point.x = 1 - point.x })
      frame.seconds += frame.seconds > 0.3 ? 4.15 : 4
    }
    expect(analyzePress(frames).reps).toEqual([{ start: 4.1, peak: 4.65, end: 5.25 }])
  })

  it('requires the starting position, both arms at the top and a visible return', () => {
    const oneArm = recording()
    oneArm.forEach((frame, i) => { frame.landmarks = pose(cycle[i], 0) })
    for (const frames of [
      [], recording(cycle.slice(3)), recording(cycle.slice(0, 8)), oneArm,
      recording(cycle.map(value => value * 0.5)),
      recording([0, 0, 0.3, 0.6, 1, 0.6, 0.3, 0, 0]),
    ]) {
      expect(analyzePress(frames)).toEqual({ status: 'inconclusive', reason: 'incomplete', reps: [] })
    }
  })

  it('rejects a changing elbow projection when a wrist never moves', () => {
    const frames = recording()
    frames.forEach((frame, index) => {
      frame.seconds = index / 5
      frame.landmarks[8].y = 0.55 - 0.09 * cycle[index]
      frame.landmarks[10].y = 0.4
    })
    expect(analyzePress(frames).reps).toEqual([])
  })

  it('does not count a replay of the same timestamps twice', () => {
    const frames = recording()
    expect(analyzePress([...frames, ...frames])).toEqual(analyzePress(frames))
  })

  it('rejects a cut straight from the lower position to the top even at a slow sample rate', () => {
    const frames = recording([0.24, 0.24, 0.78, 0.78, 0.24, 0.24])
    frames.forEach((frame, index) => { frame.seconds = index * 0.3 })
    expect(analyzePress(frames)).toEqual({ status: 'inconclusive', reason: 'visibility', reps: [] })
  })

  it('waits for both wrists to get back near their starting height on a gradual descent', () => {
    const levels = [0, 0, 0.12, 0.2, 0.36, 0.68, 0.98, 1, 0.98, 0.68, 0.36, 0.2, 0.19]
    expect(analyzePress(recording(levels)).reps).toEqual([])
    expect(analyzePress(recording([...levels, 0.05, 0])).reps).toEqual([{ start: 0.1, peak: 0.7, end: 1.3 }])
    expect(analyzePress(recording([...levels, ...cycle.slice(2)])).reps).toEqual([])
  })

  it.each([
    ['absent or ambiguous pose', frame => { frame.landmarks = null }],
    ['missing elbow', frame => { delete frame.landmarks[8] }],
    ['occluded wrist', frame => { frame.landmarks[9].score = 0.3 }],
    ['unlikely shoulder', frame => { frame.landmarks[6].score = 0.1 }],
    ['missing hip score', frame => { delete frame.landmarks[11].score }],
    ['invalid score', frame => { frame.landmarks[5].score = NaN }],
    ['missing centerline', frame => { frame.landmarks[0] = null }],
    ['cropped wrist', frame => { frame.landmarks[10].y = -0.01 }],
    ['broken timestamp', frame => { frame.seconds = NaN }],
  ])('breaks the cycle on %s', (_, change) => {
    const frames = recording()
    change(frames[6])
    expect(analyzePress(frames)).toEqual({ status: 'inconclusive', reason: 'visibility', reps: [] })
  })

  it('does not join shots across camera cuts or timestamp gaps and recovers on the next cycle', () => {
    for (const change of [
      frame => { frame.seconds += 1 },
      frame => { frame.seconds -= 0.2 },
      frame => { frame.landmarks.forEach(point => { point.x += 0.1 }) },
    ]) {
      const frames = recording([...cycle, ...cycle])
      frames.slice(7).forEach(change)
      expect(analyzePress(frames).reps).toEqual([{ start: frames[12].seconds, peak: frames[16].seconds, end: frames[20].seconds }])
    }
  })

  it('ignores an entire missing pose without joining the movement on either side of it', () => {
    const frames = recording([...cycle, ...cycle])
    frames[7] = null
    expect(analyzePress(frames)).toEqual({ status: 'ok', reps: [{ start: 1.2, peak: 1.6, end: 2 }] })
  })

  it('accepts moderately confident MoveNet points and rejects a low score on either arm', () => {
    const frames = recording()
    for (const frame of frames) frame.landmarks.forEach(point => { point.score = 0.45 })
    expect(analyzePress(frames).reps).toHaveLength(1)
    frames[4].landmarks[10].score = 0.2
    expect(analyzePress(frames)).toEqual({ status: 'inconclusive', reason: 'visibility', reps: [] })
  })

  it('flags shots where the arms overlap or the view turns oblique part way through a repetition', () => {
    const frames = recording()
    for (const { landmarks } of frames.slice(6)) {
      landmarks[0].x += 0.05
      landmarks[11].x += 0.04
      landmarks[12].x += 0.04
    }
    expect(analyzePress(frames)).toEqual({ status: 'inconclusive', reason: 'angle', reps: [] })
    const overlap = recording()
    for (const frame of overlap) frame.landmarks[5].x = frame.landmarks[6].x
    expect(analyzePress(overlap).reason).toBe('angle')
  })
})
