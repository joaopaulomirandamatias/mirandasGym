import { describe, expect, it } from 'vitest'
import { PHONE_VIDEO_SEC } from '../../src/lib/set-videos.js'
import { evaluateBuddyVideo } from '../check-buddy-video-benchmark.mjs'
import './reference.js'

const { referenceFile, revise, step } = globalThis.BuddyReference

// Synthetic intervals verify the file contract. None represent an observed model result.
const rep = (start, peak, end) => ({ start, peak, end })
const a = rep(0, 0.7, 1.5)
const b = rep(1.5, 2.2, 3)
const file = overrides => referenceFile({ caseNumber: '17', durationSeconds: 3, reps: [a, b], ...overrides })
const withPrediction = (input, buddy) => evaluateBuddyVideo({
  exerciseId: input.exerciseId, samples: input.samples.map(sample => ({ ...sample, buddy })),
})

describe('Referência profissional local do exercício 0405', () => {
  it('exporta só os campos permitidos e aceita uma medição separada do Buddy', () => {
    const data = file({ filename: 'private.webm', name: 'no', buddy: { status: 'ok' }, reps: [{ ...a, landmarks: [1] }, b] })
    expect(data).toEqual({ exerciseId: '0405', samples: [
      { caseNumber: 17, durationSeconds: 3, reference: { status: 'ok', reps: [a, b] } },
    ] })
    expect(() => evaluateBuddyVideo(data)).toThrow() // A professional label alone is never a benchmark result.
    expect(withPrediction(data, { status: 'ok', reps: [b] }).timing).toMatchObject({ referenceReps: 2, predictedReps: 1, matched: 1 })
  })

  it.each(['cut', 'occlusion', 'angle', 'incomplete', 'multiple', 'duration'])('exporta a recusa %s sem repetições', reason => {
    const durationSeconds = reason === 'duration' ? PHONE_VIDEO_SEC + 1 : 3
    const data = file({ durationSeconds, reason })
    expect(data.samples[0].reference).toEqual({ status: 'reject', reason })
    const measured = withPrediction(data, { status: 'inconclusive', reason: 'visibility' })
    expect(measured.expectedRejections.byReason[reason]).toEqual({ total: 1, falseAccepts: 0 })
  })

  it('respeita a tolerância do avaliador inclusive na fronteira', () => {
    const durationSeconds = PHONE_VIDEO_SEC + 0.1
    const atLimit = file({ durationSeconds })
    expect(withPrediction(atLimit, { status: 'ok', reps: [a] }).samples).toBe(1)
    expect(() => file({ durationSeconds, reason: 'duration' })).toThrow()
    for (const reason of ['angle', undefined]) {
      expect(() => file({ durationSeconds: durationSeconds + 0.001, reason })).toThrow()
    }
    for (const bad of [0, -1, '1', NaN, Infinity]) expect(() => file({ durationSeconds: bad })).toThrow()
  })

  it('bloqueia dados livres, identificadores inválidos e motivos desconhecidos', () => {
    for (const caseNumber of [undefined, '', 0, '1.2', '-2', '01', '1e3', '5 ', 'private', Number.MAX_SAFE_INTEGER + 1, [17]]) {
      expect(() => file({ caseNumber })).toThrow(/número de caso/)
    }
    for (const reason of ['name', '', 'toString', null, ['cut']]) expect(() => file({ reason })).toThrow(/motivo/)
  })

  it('recusa tempos ausentes, sobrepostos, fora da duração ou em ordem errada', () => {
    for (const reps of [null, [], [{}], [null], [b, a], [a, a], [rep(-1, 0, 1)], [rep(0, 1, 4)],
      [rep(0, 0, 1)], [rep(0, 1, 1)], [rep(0, 2, 1)], [rep(0, NaN, 1)], [rep(0, '1', 2)]]) {
      expect(() => file({ reps })).toThrow()
    }
  })

  it('insere uma repetição esquecida e permite corrigir sem perder outras marcações', () => {
    const reps = [b]
    const inserted = revise(reps, a, -1, 3)
    expect(inserted).toEqual([a, b])
    expect(reps).toEqual([b])
    expect(revise(inserted, rep(0, .9, 1), 0, 3)).toEqual([rep(0, .9, 1), b])
    expect(() => revise(inserted, rep(0, .9, 2), 0, 3)).toThrow(/sobrepõem/)
    expect(inserted).toEqual([a, b])
  })

  it('usa a taxa informada e respeita os limites do vídeo', () => {
    expect(step(0, 25, 1, 3)).toBe(0.04)
    expect(step(1, 29.97, -1, 3)).toBeCloseTo(1 - 1 / 29.97)
    expect(step(0, 25, -1, 3)).toBe(0)
    expect(step(3, 25, 1, 3)).toBe(3)
    for (const rate of [NaN, 0, -1, 241]) expect(() => step(0, rate, 1, 3)).toThrow()
  })
})
