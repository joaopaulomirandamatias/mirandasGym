import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { PHONE_VIDEO_SEC } from '../../src/lib/set-videos.js'
import { evaluateBuddyVideo } from '../check-buddy-video-benchmark.mjs'
import { readReference } from '../buddy-video-evaluate/benchmark.mjs'
import './reference.js'

const { referenceFile, hashVideo, revise, step } = globalThis.BuddyReference

// Synthetic intervals verify the file contract. None represent an observed model result.
const rep = (start, peak, end) => ({ start, peak, end })
const a = rep(0, 0.7, 1.5)
const b = rep(1.5, 2.2, 3)
const videoSha256 = createHash('sha256').update('synthetic').digest('hex')
const file = overrides => referenceFile({ caseNumber: '17', durationSeconds: 3, videoSha256, reps: [a, b], ...overrides })
const withPrediction = (input, buddy) => evaluateBuddyVideo({
  exerciseId: input.exerciseId,
  samples: input.samples.map(({ caseNumber, durationSeconds, reference }) => ({ caseNumber, durationSeconds, reference, buddy })),
})

describe('Referência profissional local do exercício 0405', () => {
  it('identifica todos os bytes, independentemente do nome, e distingue uma alteração no fim', async () => {
    const bytes = new Uint8Array([0, 1, 2, 128, 255])
    const expected = createHash('sha256').update(bytes).digest('hex')
    expect(await hashVideo(new File([bytes], '1.mp4'))).toBe(expected)
    expect(await hashVideo(new File([bytes], '2.mp4'))).toBe(expected)
    bytes[4] = 254
    const other = await hashVideo(new File([bytes], '1.mp4'))
    expect(other).toMatch(/^[0-9a-f]{64}$/)
    expect(other).not.toBe(expected)
  })

  it('recusa arquivos vazios e maiores que 128 MiB antes da leitura, sem expor dados locais', async () => {
    const size = 128 * 1024 * 1024
    const arrayBuffer = vi.fn().mockRejectedValue(new Error('private/path/test.mp4'))
    for (const invalid of [0, -1, undefined, size + 1]) {
      await expect(hashVideo({ size: invalid, arrayBuffer })).rejects.toThrow(/128 MiB/)
    }
    expect(arrayBuffer).not.toHaveBeenCalled()
    await expect(hashVideo({ size, arrayBuffer })).rejects.toThrow('Não foi possível verificar o arquivo inteiro. Selecione o vídeo novamente.')
    expect(arrayBuffer).toHaveBeenCalledOnce()
    await expect(hashVideo({ size: 4, arrayBuffer: async () => new ArrayBuffer(3) })).rejects.toThrow(/arquivo inteiro/)
  })

  it('impede exportação de marcação ou recusa sem identificador SHA-256 válido', () => {
    for (const hash of [undefined, null, '', videoSha256.toUpperCase(), videoSha256.slice(1), videoSha256 + 'a', 'x'.repeat(64), [videoSha256]]) {
      expect(() => file({ videoSha256: hash })).toThrow(/verificação local/)
      expect(() => file({ videoSha256: hash, reason: 'angle' })).toThrow(/verificação local/)
    }
  })

  it('exporta só os campos permitidos e aceita uma medição separada do Buddy', () => {
    const data = file({ filename: 'private.webm', name: 'no', buddy: { status: 'ok' }, reps: [{ ...a, landmarks: [1] }, b] })
    expect(data).toEqual({ exerciseId: '0405', samples: [
      { caseNumber: 17, durationSeconds: 3, videoSha256, reference: { status: 'ok', reps: [a, b] } },
    ] })
    expect(readReference(data)).toEqual(data.samples[0])
    expect(() => evaluateBuddyVideo(data)).toThrow() // A professional label alone is never a benchmark result.
    expect(withPrediction(data, { status: 'ok', reps: [b] }).timing).toMatchObject({ referenceReps: 2, predictedReps: 1, matched: 1 })
  })

  it.each(['cut', 'occlusion', 'angle', 'incomplete', 'multiple', 'duration'])('exporta a recusa %s sem repetições', reason => {
    const durationSeconds = reason === 'duration' ? PHONE_VIDEO_SEC + 1 : 3
    const data = file({ durationSeconds, reason })
    expect(data.samples[0].reference).toEqual({ status: 'reject', reason })
    expect(readReference(data)?.videoSha256).toBe(videoSha256)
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
