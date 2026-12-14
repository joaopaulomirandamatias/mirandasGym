import { isAssisted, isBodyweightEq } from './exercises.js'
import { modeOf } from './history.js'
import { exerciseMuscleSnapshot } from './muscles.js'

const record = value => value && typeof value === 'object' && !Array.isArray(value)
const hasId = value => (typeof value === 'string' && value.length > 0) || Number.isInteger(value)
const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) : ''

function captureEntry(entry, definition) {
  const { n, eq, bp, assisted } = definition
  const existingName = label(entry.n)
  const name = existingName || label(entry.muscleSnapshot?.n) || label(n) || label(definition.name)
  const target = record(entry.target) ? entry.target : {}
  // Pass the definition from this profile to the same mode/bodyweight rules, without a lookup
  // in the mutable catalogue index. A pull can remove that exercise or switch the current index.
  const mode = modeOf({ ...target, id: definition })
  const bodyweight = target.bodyweight == null && isBodyweightEq(definition)
  const assistance = typeof assisted === 'boolean' ? assisted : isAssisted({ n, eq }) || undefined
  const keepMuscles = record(entry.muscleSnapshot) && Object.keys(entry.muscleSnapshot).length > 0
  const snapshot = keepMuscles ? null : exerciseMuscleSnapshot({ ...definition, n: name || undefined, bp: label(bp) || undefined })
  const addName = name && !existingName
  const addSnapshot = snapshot && Object.keys(snapshot).length > 0
  const addAssistance = typeof assistance === 'boolean' && target.assisted == null
  const updateTarget = mode !== target.mode || bodyweight || addAssistance
  if (!addName && !addSnapshot && !updateTarget) return entry
  const next = { ...entry }
  if (addName) next.n = name
  if (addSnapshot) next.muscleSnapshot = snapshot
  if (updateTarget) {
    next.target = { ...target, mode }
    if (bodyweight) next.target.bodyweight = true
    if (addAssistance) next.target.assisted = assistance
  }
  return next
}

/** Keep a custom exercise readable in its session even if the account later removes its definition. */
export function captureSessionExerciseDetails(active, customEx) {
  if (!Array.isArray(active?.entries) || !active.entries.length || !Array.isArray(customEx) || !customEx.length) return active
  const definitions = new Map()
  for (const definition of customEx) if (record(definition) && hasId(definition.id)) definitions.set(String(definition.id), definition)
  let entries
  active.entries.forEach((entry, index) => {
    const definition = record(entry) && hasId(entry.id) ? definitions.get(String(entry.id)) : null
    if (!definition) return
    const next = captureEntry(entry, definition)
    if (next === entry) return
    entries ??= active.entries.slice()
    entries[index] = next
  })
  return entries ? { ...active, entries } : active
}
