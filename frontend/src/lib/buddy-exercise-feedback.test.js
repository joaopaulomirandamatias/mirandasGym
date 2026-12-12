import { describe, expect, it } from 'vitest'
import { buddyExerciseFeedback, recentBuddyExercise } from './buddy-exercise-feedback.js'

const set = (r, extra) => ({ r, w: 20, done: true, ...extra })
const exercise = (mode, sets, target = {}) => ({ id: '0025', target: { mode, ...target }, sets })

describe('Buddy exercise summary', () => {
  it('requires recorded work and ignores pending warm-ups', () => {
    const warmup = set(10, { phase: 'warmup', done: false })
    expect(buddyExerciseFeedback(exercise('reps', [warmup]))).toBeNull()
    expect(buddyExerciseFeedback(exercise('reps', [set('', { done: true })]))).toBeNull()
    expect(buddyExerciseFeedback(exercise('reps', [set(3), set(5, { done: false })]))).toBeNull()
    expect(buddyExerciseFeedback(exercise('reps', [warmup, set(5)]))).toMatchObject({ sets: 1, reps: 5 })
  })

  it('sums both limbs and drop reps but keeps rest-pause work in the main total', () => {
    const left = set(5, { type: 'dropset', drops: [set(2)] })
    const right = set(4)
    const twoSides = { sides: { L: left, R: right }, done: true, r: 99 }
    const restPause = set(9, { type: 'restpause', clusters: [set(4), set(2)] })
    const entry = exercise('reps', [twoSides, restPause], { side: true })
    expect(buddyExerciseFeedback(entry)).toMatchObject({ sets: 2, reps: 20 })
    expect(buddyExerciseFeedback(exercise('reps', [{ ...twoSides, sides: { L: left, R: { ...right, done: false } } }]))).toBeNull()
  })

  it('sums the actual time, cardio distance and distance logged in metres', () => {
    const holds = [{ sec: 30, side: 'L', done: true }, { sec: 40, side: 'R', done: true }]
    expect(buddyExerciseFeedback(exercise('time', holds, { side: true }))).toMatchObject({ sets: 1, seconds: 70 })
    const cardio = [{ min: 10, km: 1.03, speed: 5, done: true }, { min: 10, speed: 6, done: true }]
    const cardioSummary = buddyExerciseFeedback(exercise('cardio', cardio))
    expect(cardioSummary).toMatchObject({ sets: 2, minutes: 20 })
    expect(cardioSummary.km).toBeCloseTo(2.03)
    expect(buddyExerciseFeedback(exercise('distance', [{ m: 45, done: true }]))).toMatchObject({ sets: 1, metres: 45 })
  })

  it('compares the first work set only with the matching prior set', () => {
    const today = exercise('reps', [set(15, { phase: 'warmup' }), set(9), set(4)])
    const last = exercise('reps', [set(8), set(8)])
    expect(buddyExerciseFeedback(today, last).trend).toEqual({ dir: 1, by: 'r', delta: 1 })
    expect(buddyExerciseFeedback(today, exercise('time', [{ sec: 60, done: true }])).trend).toBeNull()
    expect(buddyExerciseFeedback(today, exercise('reps', [set(8)], { dbLoad: 'total' })).trend).toBeNull()
    expect(buddyExerciseFeedback({ ...today, noProg: true }, last).trend).toBeNull()
  })

  it('keeps the latest completed partner visible after the active exercise moves on', () => {
    const entries = [
      exercise('reps', [set(5, { at: 4 })]),
      exercise('reps', [set(7, { at: 6, done: false })]),
      exercise('reps', [set(9, { at: 3 })]),
    ]
    expect(recentBuddyExercise(entries, 1)).toBe(0)
    expect(recentBuddyExercise(entries, 2)).toBe(2)
    expect(recentBuddyExercise([entries[1]], 0)).toBe(-1)
  })
})
