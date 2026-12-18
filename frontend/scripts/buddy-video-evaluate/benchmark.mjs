import { PHONE_VIDEO_SEC } from '../../src/lib/set-videos.js'

const rejectionReasons = ['cut', 'occlusion', 'angle', 'incomplete', 'multiple', 'duration']
const buddyReason = reason => reason === 'occlusion' ? 'visibility' : reason
const inconclusiveReasons = rejectionReasons.map(buddyReason)
const phases = ['start', 'peak', 'end']
const ratio = (a, b) => b ? a / b : null
const durations = {
  up: rep => rep.peak - rep.start,
  down: rep => rep.end - rep.peak,
  total: rep => rep.end - rep.start,
}

function recordReason(counts, reason) {
  counts[reason] = (counts[reason] ?? 0) + 1
}

function meanErrors(errors, matched) {
  return matched ? Object.fromEntries(Object.entries(errors).map(([key, error]) =>
    [key, Number((error / matched).toFixed(6))])) : null
}

function onlyFields(value, fields) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key))
}

function validAnnotation(annotation, duration, professional) {
  if (!onlyFields(annotation, ['status', 'reason', 'reps'])) return false
  const { status, reason, reps } = annotation
  if (status !== 'ok') {
    if (reps !== undefined && (!Array.isArray(reps) || reps.length)) return false
    return professional
      ? status === 'reject' && rejectionReasons.includes(reason)
      : status === 'inconclusive' && inconclusiveReasons.includes(reason)
  }
  if (reason !== undefined || !Array.isArray(reps) || !reps.length) return false
  let lastEnd = 0
  for (const rep of reps) {
    if (!onlyFields(rep, phases) || !phases.every(phase => Number.isFinite(rep[phase])) ||
        rep.start < lastEnd || rep.start >= rep.peak || rep.peak >= rep.end || rep.end > duration) return false
    lastEnd = rep.end
  }
  return true
}

// A missed repetition must not shift later pairs. Both peaks must lie inside the intersection,
// which must cover at least half the union. Each repetition can contribute at most once.
function compareTimes(reference, predicted, timing) {
  let i = 0
  let j = 0
  while (i < reference.length && j < predicted.length) {
    const expected = reference[i]
    const observed = predicted[j]
    const start = Math.max(expected.start, observed.start)
    const end = Math.min(expected.end, observed.end)
    const union = Math.max(expected.end, observed.end) - Math.min(expected.start, observed.start)
    if (end - start >= union / 2 && start < Math.min(expected.peak, observed.peak) &&
        Math.max(expected.peak, observed.peak) < end) {
      for (const phase of phases) timing.error[phase] += Math.abs(expected[phase] - observed[phase])
      for (const [phase, duration] of Object.entries(durations)) {
        timing.durationError[phase] += Math.abs(duration(observed) - duration(expected))
      }
      timing.matched++
      i++
      j++
    } else if (expected.end <= observed.end) i++
    else j++
  }
}

function validReference(sample) {
  const { caseNumber, durationSeconds, reference } = sample ?? {}
  return Number.isSafeInteger(caseNumber) && caseNumber > 0 &&
    Number.isFinite(durationSeconds) && durationSeconds > 0 &&
    validAnnotation(reference, durationSeconds, true) &&
    (durationSeconds > PHONE_VIDEO_SEC + 0.1) === (reference.reason === 'duration')
}

// A blind reference is always a single case without a precomputed prediction.
export function readReference(input) {
  if (!onlyFields(input, ['exerciseId', 'samples']) || input.exerciseId !== '0405' ||
      !Array.isArray(input.samples) || input.samples.length !== 1) return null
  const sample = input.samples[0]
  if (!onlyFields(sample, ['caseNumber', 'durationSeconds', 'reference', 'videoSha256']) || !validReference(sample)) return null
  // Only a blind, local reference may bind itself to a video. The CLI takes anonymous samples.
  if (Object.hasOwn(sample, 'videoSha256') &&
      (typeof sample.videoSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sample.videoSha256))) return null
  return sample
}

export function evaluateBuddyVideo(input) {
  if (!onlyFields(input, ['exerciseId', 'samples']) || input.exerciseId !== '0405' ||
      !Array.isArray(input.samples) || !input.samples.length) {
    throw new Error('Informe exerciseId "0405" e uma lista de amostras em samples.')
  }
  const seen = new Set()
  const evaluable = { total: 0, inconclusive: 0, withinOne: 0, buddyReasons: {} }
  const expectedRejections = { total: 0, correct: 0, correctReasons: 0, falseAccepts: 0, byReason: {}, buddyReasons: {} }
  const timing = {
    referenceReps: 0, predictedReps: 0, matched: 0,
    error: { start: 0, peak: 0, end: 0 }, durationError: { up: 0, down: 0, total: 0 },
  }

  for (const [index, sample] of input.samples.entries()) {
    const { caseNumber, durationSeconds, reference, buddy } = sample ?? {}
    if (!onlyFields(sample, ['caseNumber', 'durationSeconds', 'reference', 'buddy']) ||
        !validReference(sample) || seen.has(caseNumber) || !validAnnotation(buddy, durationSeconds, false)) {
      throw new Error(`Amostra ${index + 1} inválida ou repetida. Confira o número, a duração e as marcações.`)
    }
    seen.add(caseNumber)

    if (reference.status === 'reject') {
      expectedRejections.total++
      const group = expectedRejections.byReason[reference.reason] ??= { total: 0, falseAccepts: 0 }
      group.total++
      if (buddy.status === 'ok') {
        expectedRejections.falseAccepts++
        group.falseAccepts++
      } else {
        // Keep the original refusal count even when the detector gave a different reason.
        expectedRejections.correct++
        if (buddy.reason === buddyReason(reference.reason)) expectedRejections.correctReasons++
        recordReason(expectedRejections.buddyReasons[reference.reason] ??= {}, buddy.reason)
      }
      continue
    }

    evaluable.total++
    timing.referenceReps += reference.reps.length
    if (buddy.status === 'inconclusive') {
      evaluable.inconclusive++
      recordReason(evaluable.buddyReasons, buddy.reason)
      continue
    }
    if (Math.abs(buddy.reps.length - reference.reps.length) <= 1) evaluable.withinOne++
    timing.predictedReps += buddy.reps.length
    compareTimes(reference.reps, buddy.reps, timing)
  }

  const { referenceReps, predictedReps, matched, error, durationError } = timing
  return {
    exerciseId: input.exerciseId,
    samples: seen.size,
    evaluable: {
      ...evaluable, withinOneRate: ratio(evaluable.withinOne, evaluable.total), targetRate: 0.9,
      inconclusiveRate: ratio(evaluable.inconclusive, evaluable.total),
    },
    expectedRejections: {
      ...expectedRejections,
      falseAcceptRate: ratio(expectedRejections.falseAccepts, expectedRejections.total),
      reasonMatchRate: ratio(expectedRejections.correctReasons, expectedRejections.correct),
    },
    timing: {
      referenceReps, predictedReps, matched,
      missed: referenceReps - matched, extra: predictedReps - matched,
      coverage: ratio(matched, referenceReps), precision: ratio(matched, predictedReps),
      meanAbsoluteErrorSeconds: meanErrors(error, matched),
      meanAbsoluteDurationErrorSeconds: meanErrors(durationError, matched),
    },
  }
}
