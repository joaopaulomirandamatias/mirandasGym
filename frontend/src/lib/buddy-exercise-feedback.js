import { distanceKmOf } from './distance.js'
import { entryDbLoad } from './dumbbells.js'
import { isBw, isPerSide, modeOf, setsFromRows } from './history.js'
import { setTrendsFor } from './set-trend.js'
import { dropsOf, isSideSet, isWarmupRow } from './workout-model.js'

const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0

function completedRows(entry) {
  const rows = (entry?.sets || []).filter(row => row && !isWarmupRow(row))
  return rows.every(row => isSideSet(row)
    ? row.sides.L.done === true && row.sides.R.done === true
    : row.done === true) ? rows : []
}

function repsOf(row) {
  if (isSideSet(row)) return repsOf(row.sides.L) + repsOf(row.sides.R)
  // The main row already includes rest-pause reps. Only drop sets add reps to its total.
  return positive(row.r) + dropsOf(row).reduce((sum, drop) => sum + positive(drop?.r), 0)
}

export function buddyExerciseFeedback(entry, last, { formula } = {}) {
  const rows = completedRows(entry)
  if (!rows.length) return null
  const config = { ...entry.target, id: entry.id }
  const mode = modeOf(config)
  const sum = read => rows.reduce((total, row) => total + positive(read(row)), 0)
  const reps = mode === 'reps' ? sum(repsOf) : 0
  const seconds = mode === 'time' ? sum(row => row.sec) : 0
  const minutes = mode === 'cardio' ? sum(row => row.min) : 0
  const km = mode === 'cardio' ? sum(distanceKmOf) : 0
  const metres = mode === 'distance' ? sum(row => row.m) : 0
  if (!(reps || seconds || minutes || km || metres)) return null

  const previous = last?.sets?.[0]
  const lastConfig = { ...last?.target, id: entry.id }
  const first = rows[0]
  // The first work set has a clear counterpart. With different load conventions, a different
  // limb or a rehab/deload entry, keep the recorded work without interpreting the difference.
  const comparable = previous && !entry.noProg && mode !== 'distance' &&
    isSideSet(first) === isSideSet(previous) && first.side === previous.side &&
    entryDbLoad(entry) === entryDbLoad(last) &&
    isPerSide(config) === isPerSide(lastConfig) && isBw(config) === isBw(lastConfig)
  const trend = comparable ? setTrendsFor(entry, last, { formula, mode })[entry.sets.indexOf(first)] : null
  return { sets: setsFromRows(config, rows.length), reps, seconds, minutes, km, metres, trend }
}

// When the card/focus view advances automatically, the finished exercise is still readable.
// Prefer the one the person is looking at, then the latest actual completion in the session.
export function recentBuddyExercise(entries, current) {
  if (completedRows(entries[current]).length) return current
  let index = -1
  let latest = -1
  entries.forEach((entry, i) => {
    const rows = completedRows(entry)
    if (!rows.length) return
    const at = rows.reduce((max, row) => Math.max(max, positive(row.at)), 0)
    if (at >= latest) {
      index = i
      latest = at
    }
  })
  return index
}
