import { PHONE_VIDEO_SEC } from '../../src/lib/set-videos.js'

const rejectionReasons = ['cut', 'occlusion', 'angle', 'incomplete', 'multiple', 'duration']
const inconclusiveReasons = ['visibility', 'angle', 'incomplete', 'duration']
const phases = ['start', 'peak', 'end']
const ratio = (a, b) => b ? a / b : null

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
  return onlyFields(sample, ['caseNumber', 'durationSeconds', 'reference']) && validReference(sample) ? sample : null
}

export function evaluateBuddyVideo(input) {
  if (!onlyFields(input, ['exerciseId', 'samples']) || input.exerciseId !== '0405' ||
      !Array.isArray(input.samples) || !input.samples.length) {
    throw new Error('Informe exerciseId "0405" e uma lista de amostras em samples.')
  }
  const seen = new Set()
  const evaluable = { total: 0, inconclusive: 0, withinOne: 0 }
  const expectedRejections = { total: 0, correct: 0, falseAccepts: 0, byReason: {} }
  const timing = { referenceReps: 0, predictedReps: 0, matched: 0, error: { start: 0, peak: 0, end: 0 } }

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
      } else expectedRejections.correct++
      continue
    }

    evaluable.total++
    timing.referenceReps += reference.reps.length
    if (buddy.status === 'inconclusive') {
      evaluable.inconclusive++
      continue
    }
    if (Math.abs(buddy.reps.length - reference.reps.length) <= 1) evaluable.withinOne++
    timing.predictedReps += buddy.reps.length
    compareTimes(reference.reps, buddy.reps, timing)
  }

  const { referenceReps, predictedReps, matched, error } = timing
  return {
    exerciseId: input.exerciseId,
    samples: seen.size,
    evaluable: { ...evaluable, withinOneRate: ratio(evaluable.withinOne, evaluable.total), targetRate: 0.9 },
    expectedRejections: {
      ...expectedRejections,
      falseAcceptRate: ratio(expectedRejections.falseAccepts, expectedRejections.total),
    },
    timing: {
      referenceReps, predictedReps, matched, coverage: ratio(matched, referenceReps),
      meanAbsoluteErrorSeconds: matched ? Object.fromEntries(
        phases.map(phase => [phase, Number((error[phase] / matched).toFixed(6))])
      ) : null,
    },
  }
}
