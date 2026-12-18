import { PHONE_VIDEO_SEC } from './set-videos.js'

// Match reviewPress's allowance for clip metadata and analyzePress's minimum phase.
const MAX_END = PHONE_VIDEO_SEC + 0.1
const MIN_PHASE = 0.25

// The duration arrays are private to this calculation. Leave detector output in video order.
function median(values) {
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

/** Seconds per complete press. Reject the whole series if any cycle is inconsistent. */
export function setTempo(reps) {
  if (!Array.isArray(reps) || !reps.length) return null
  const up = [], down = [], total = []
  let previousEnd = 0
  for (const rep of reps) {
    if (!rep || typeof rep !== 'object' || Array.isArray(rep)) return null
    const { start, peak, end } = rep
    if (!Number.isFinite(start) || !Number.isFinite(peak) || !Number.isFinite(end) ||
        start < previousEnd || end > MAX_END || peak - start < MIN_PHASE || end - peak < MIN_PHASE) return null

    up.push(peak - start)
    down.push(end - peak)
    total.push(end - start)
    previousEnd = end
  }

  // Each cycle has its own total. The two phase medians can come from different cycles.
  return {
    count: reps.length, up: median(up), down: median(down), total: median(total),
    spread: reps.length < 3 ? null : Math.max(...total) - Math.min(...total),
  }
}

/** Signed differences in seconds. Leave all rounding to the display. */
export function compareTempo(recentReps, previousReps) {
  const recent = setTempo(recentReps)
  const previous = setTempo(previousReps)
  if (!recent || !previous) return null
  return {
    recent, previous,
    delta: {
      up: recent.up - previous.up,
      down: recent.down - previous.down,
      total: recent.total - previous.total,
      spread: recent.spread == null || previous.spread == null ? null : recent.spread - previous.spread,
    },
  }
}
