import { allExercises, canonicalExId, isCustomEx } from './exercises.js'
import { ACC_V, ALL_EQUIPMENT, accessoriesOf, eqAvailable, kitAvailable, kitOf, profileEquipment } from './equipment.js'
import { MACHINE_EQ, NO_MACHINE, machineKindOf, profileMachines } from './machine-kinds.js'
import { suggestedSubstitutes, SUBSTITUTE_FAMILIES } from './exercise-substitutes.js'
import { pickableExercises } from './plan-exercise-access.js'
import { defaultConfig, modeOf, pickedExerciseConfig } from './history.js'
import { ownBackupConfig } from './routine-backups.js'
import { buildPlannedEntry } from './session-start.js'
import { isPyramid, pyramidRestFor } from './pyramid.js'
import { ownSetRest, restSecFor, sideRestFor, transitionRestFor, warmupRestSecFor } from './supersetFlow.js'
import { clustersOf, dropsOf, isSideSet, isWarmupRow } from './workout-model.js'
import { programmeSlot, programmeStatus } from './programmes.js'
import { targetsFor } from './session-targets.js'
import { isDeloadDay } from './deload-cycle.js'

export const ADAPT_MINUTES = { min: 5, max: 180 }
const SETUP_SECONDS = 90
const SIDE_SWITCH_SECONDS = 10
const CARDIO_MIN = 5
const MAX_REVIEWED_OPTIONS = 3
const AUTO_LIFTS = new Set(['strength', 'calisthenics'])
const MOVEMENT = new Map(Object.entries(SUBSTITUTE_FAMILIES).flatMap(([family, ids]) => ids.map(id => [id, family])))
const BODYWEIGHT_SUPPORT = /\b(?:step[- ]?ups?|box|chair|table|dip bars?|parallel bars|wall bars|stability ball|swiss ball|bosu|equipment)\b/i

const exerciseId = ex => canonicalExId(ex?.id)
const workSets = cfg => Math.max(1, Math.round(Number(cfg.sets) || 1))
const positive = n => Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : 0
const movementGroup = ex => MOVEMENT.get(exerciseId(ex)) || `${ex.cat || 'custom'}:${ex.tg || ex.bp || ex.id}`
const isTreadmill = ex => /\btreadmill\b/i.test(ex.n || '')

function routineEquipment(exercises) {
  const equipment = new Set()
  const machines = new Set()
  const kit = []
  for (const ex of exercises) {
    if (!ex) continue
    for (const accessory of accessoriesOf(ex)) equipment.add(accessory)
    kit.push(...kitOf(ex))
    if (isTreadmill(ex)) {
      kit.push('treadmill')
    } else if (MACHINE_EQ.includes(ex.eq)) {
      // Broad machine tags do not establish access to a different machine.
      const kind = machineKindOf(ex)
      if (kind && kind !== NO_MACHINE && kind !== 'cardio' && kind !== 'other') machines.add(kind)
    } else if (ALL_EQUIPMENT.includes(ex.eq)) {
      equipment.add(ex.eq)
    }
  }
  return { accV: ACC_V, equipment: [...equipment], machines: [...machines], kit }
}

function canUse(ex, profile, equipment, machines) {
  if (!ex) return false
  if (ex.eq !== 'body weight' && !ALL_EQUIPMENT.includes(ex.eq) && !ex.kit?.length) return false
  // The legacy catalogue also has treadmills tagged as stationary bikes. A bike selection
  // cannot confirm a treadmill; an existing gym can declare one explicitly in its own kit.
  if (isTreadmill(ex)) {
    return kitAvailable(profile, { kit: ['esteira'] }) || kitAvailable(profile, { kit: ['treadmill'] })
  }
  // Some bodyweight catalogue entries use a box or chair that a bare equipment selection
  // cannot declare. Keep them available in the explicit "equipment as planned" mode.
  if (ex.eq === 'body weight' && BODYWEIGHT_SUPPORT.test(ex.n || '')) return false
  return kitAvailable(profile, ex) && eqAvailable(equipment, ex, machines)
}

function replacementConfig(S, slot, { id, backupId }) {
  const mode = modeOf(slot)
  const chosen = backupId && (ownBackupConfig(slot, backupId) || ownBackupConfig(slot, id))
  if (chosen && modeOf({ id, ...chosen }) === mode) {
    return { ...structuredClone(chosen), id, sets: Math.min(workSets(slot), workSets(chosen)) }
  }
  const base = pickedExerciseConfig(id, mode, S)
  // The new movement starts from its own config and history. A load, a progression target
  // or an intensifier prescribed for one lift cannot carry over to another as a unit conversion.
  const next = {
    ...base, id, sets: Math.min(workSets(slot), workSets(base)),
    ...(slot.restSec > 0 ? { restSec: slot.restSec } : {})
  }
  if (mode === 'reps' && slot.reps > 0) {
    const perSide = slot.side ? Math.max(1, Math.floor(slot.reps / 2)) : slot.reps
    const ceiling = base.side ? perSide * 2 : slot.reps
    next.reps = Math.min(base.reps, ceiling)
  }
  return next
}

function optionsFor(S, slot, from, available, eligible, reviewedPool) {
  if (!from) return []
  const options = available(from) ? [{ id: slot.id, swap: null }] : []
  const mode = modeOf(slot)
  const fits = candidate => modeOf({ id: candidate.id, ...defaultConfig(candidate.id, undefined, S) }) === mode
  const backups = new Set()
  for (const backupId of Array.isArray(slot.subs) ? slot.subs : []) {
    const candidate = eligible.get(canonicalExId(backupId))
    if (!candidate || backups.has(candidate.id) || !fits(candidate)) continue
    backups.add(candidate.id)
    options.push({ id: candidate.id, swap: 'backup', backupId })
  }
  if (mode === 'reps' && AUTO_LIFTS.has(from.cat) && !isCustomEx(from)) {
    for (const candidate of reviewedPool) {
      if (backups.has(candidate.id) || !suggestedSubstitutes([candidate], from).length || !fits(candidate)) continue
      options.push({ id: candidate.id, swap: 'reviewed' })
    }
  }
  return options
}

function explicitSelections(slots, choices) {
  const selections = new Map()
  const reservations = new Map()
  slots.forEach(({ options }, index) => {
    const requested = canonicalExId(choices?.[index])
    const match = options.find(option => exerciseId(option) === requested)
    if (!match || (match.swap && reservations.has(match.id))) return
    selections.set(index, match)
    if (match.swap) reservations.set(match.id, index)
  })
  return { selections, reservations }
}

function displayOptions(options, selected, reservations, index) {
  let reviewed = 0
  return options.filter(option => {
    if (reservations.has(option.id) && reservations.get(option.id) !== index) return false
    return option.swap !== 'reviewed' || ++reviewed <= MAX_REVIEWED_OPTIONS || option === selected
  }).map(({ id, swap }) => ({ id, swap }))
}

function secondsOfRow(row) {
  if (isSideSet(row)) return secondsOfRow(row.sides.L) + secondsOfRow(row.sides.R)
  if (positive(row.min)) return row.min * 60
  if (positive(row.sec)) return Number(row.sec)
  if (positive(row.m)) return Math.max(35, row.m * 2)
  const extra = dropsOf(row).reduce((total, drop) => total + 4 * positive(drop.r), 0)
  const breaks = clustersOf(row).slice(1).reduce((total, cluster) => total + positive(cluster.restSec), 0)
  return Math.max(35, 4 * positive(row.r)) + extra + breaks
}

function rowRest(S, entry, i) {
  const own = ownSetRest(entry.sets[i])
  const pyramidRest = pyramidRestFor(entry.target, entry.sets, i)
  const work = restSecFor([entry], [0], S.restSec ?? 90, { idx: 0, sec: pyramidRest })
  const rest = own ?? warmupRestSecFor(entry, i, work, S.warmupRestSec)
  if (entry.sets[i]?.side === 'L' && entry.sets[i + 1]?.side === 'R') {
    return sideRestFor(entry.target, { timed: true, restAfter: rest, switchSec: SIDE_SWITCH_SECONDS }) ?? 0
  }
  return rest
}

function prepared(S, cfg) {
  // Same builder and options used by the fixed-config start flow (sheets.jsx).
  const entry = buildPlannedEntry(S, cfg, null, { noProg: true })
  const last = entry.sets.length - 1
  const rests = []
  const seconds = entry.sets.reduce((sum, row, i) => {
    const sidePause = isSideSet(row) && !entry.target?.sideRestOff ? positive(entry.target?.sideRestSec) : 0
    const rest = i < last ? rowRest(S, entry, i) : 0
    if (i < last && !isWarmupRow(row) && row.side !== 'L') rests.push(rest)
    return sum + secondsOfRow(row) + sidePause + rest
  }, 0)
  const transition = ownSetRest(entry.sets[last]) ?? transitionRestFor([entry], [0], S.nextRestSec) ?? rowRest(S, entry, last)
  return { cfg, entry, seconds, transition, rests }
}

function estimate(rows) {
  return rows.reduce((total, item, i) => total + item.seconds + Math.max(SETUP_SECONDS, rows[i - 1]?.transition || 0), 0)
}

function protectedRoutine(S, routine, iso) {
  if (routine.excludeFromProgression || routine.ex.some(slot => slot?.sg || slot?.sgCircuit)) return true
  if (!iso) return false
  const programmeOn = !!programmeStatus(S, iso)?.current
  return isDeloadDay(S, iso, programmeOn) || targetsFor(S, routine.id, iso).length > 0 ||
    (programmeOn && routine.ex.some(slot => programmeSlot(S, routine.id, slot?.id, iso)))
}

/** Adapt a one-off session using only the routine, saved gym data and the reviewed catalogue. */
export function adaptWorkout(S, routine, { minutes, profile = null, iso, appAccess, choices } = {}) {
  const out = { status: 'ready', minutes, seconds: 0, rows: [], omitted: [] }
  if (!Number.isInteger(minutes) || minutes < ADAPT_MINUTES.min || minutes > ADAPT_MINUTES.max) return { ...out, status: 'invalid-time' }
  if (!Array.isArray(routine?.ex) || !routine.ex.length) return { ...out, status: 'empty' }
  if (protectedRoutine(S, routine, iso)) return { ...out, status: 'protected-routine' }

  const byId = new Map()
  for (const ex of allExercises(S)) if (!byId.has(ex.id)) byId.set(ex.id, ex)
  const source = routine.ex.map(slot => ({ slot, from: byId.get(exerciseId(slot)) }))
  const alternativeProfile = profile || routineEquipment(source.map(({ from }) => from))
  const equipment = profileEquipment(alternativeProfile)
  const machines = profileMachines(alternativeProfile)
  const available = ex => canUse(ex, alternativeProfile, equipment, machines)
  const availableOriginal = profile ? available : ex => !!ex
  // Reserve IDs already in the routine before choosing alternatives so a swap does not make a
  // later exercise disappear. Only the new alternatives use the plan's selection catalogue.
  const originals = new Set(routine.ex.map(exerciseId))
  const backups = new Set(routine.ex.flatMap(slot => Array.isArray(slot?.subs) ? slot.subs.map(canonicalExId) : []))
  const eligible = new Map()
  for (const exercise of pickableExercises(S, appAccess)) {
    if (originals.has(exercise.id) || eligible.has(exercise.id) || (!backups.has(exercise.id) && !MOVEMENT.has(exercise.id))) continue
    // A routine alone does not say it has the support some assisted alternatives need.
    if (!profile && machineKindOf(exercise) === NO_MACHINE) continue
    if (available(exercise)) eligible.set(exercise.id, exercise)
  }
  const reviewedPool = [...eligible.values()].filter(ex => MOVEMENT.has(ex.id) && AUTO_LIFTS.has(ex.cat) && !isCustomEx(ex))
  const slots = source.map(({ slot, from }) => ({ slot, from, options: optionsFor(S, slot, from, availableOriginal, eligible, reviewedPool) }))
  const { selections, reservations } = explicitSelections(slots, choices)
  const taken = new Set(reservations.keys())
  const rows = []

  slots.forEach(({ slot, from, options }, index) => {
    const selected = selections.get(index) || options.find(option => !option.swap || !taken.has(option.id))
    if (!selected) {
      out.omitted.push({ index, id: slot?.id, reason: from ? 'equipment' : 'missing' })
      return
    }
    const { swap } = selected
    if (swap) taken.add(selected.id)
    const cfg = swap ? replacementConfig(S, slot, selected) : structuredClone(slot)
    const alternatives = displayOptions(options, selected, reservations, index)
    rows.push({ ...prepared(S, cfg), index, from: slot.id, swap, alternatives,
      group: movementGroup(from), initialSets: workSets(cfg), initialMinutes: modeOf(cfg) === 'cardio' ? (cfg.min || 20) : null })
  })

  const budget = minutes * 60
  let seconds = estimate(rows)
  while (rows.length && seconds > budget) {
    const count = new Map()
    for (const row of rows) count.set(row.group, (count.get(row.group) || 0) + 1)
    const redundantFirst = (a, b) => count.get(b.group) - count.get(a.group)
    const shortenCardio = rows.filter(({ cfg }) => modeOf(cfg) === 'cardio' && Number(cfg.min || 20) > CARDIO_MIN)
      .sort((a, b) => redundantFirst(a, b) || (b.cfg.min || 20) - (a.cfg.min || 20) || b.index - a.index)[0]
    if (shortenCardio) {
      const block = shortenCardio.cfg
      const excess = Math.ceil((seconds - budget) / (60 * workSets(block)))
      const cfg = { ...block, min: Math.max(CARDIO_MIN, Math.floor((block.min || 20) - excess)) }
      Object.assign(shortenCardio, prepared(S, cfg))
    } else {
      const removeSet = rows.filter(({ cfg }) => workSets(cfg) > 1 && !isPyramid(cfg) && !cfg.intensifier && !cfg.lastToFailure)
        .sort((a, b) => redundantFirst(a, b) || workSets(b.cfg) - workSets(a.cfg) || b.index - a.index)[0]
      if (removeSet) {
        const cfg = { ...removeSet.cfg, sets: workSets(removeSet.cfg) - 1 }
        delete cfg.setsMax
        Object.assign(removeSet, prepared(S, cfg))
      } else {
        const drop = [...rows].sort((a, b) => redundantFirst(a, b) || b.index - a.index)[0]
        rows.splice(rows.indexOf(drop), 1)
        const selectable = drop.alternatives.length > 1 ? { alternatives: drop.alternatives, selectedId: drop.cfg.id } : {}
        out.omitted.push({ index: drop.index, id: drop.from, reason: 'time', ...selectable })
      }
    }
    seconds = estimate(rows)
  }

  return { ...out, status: rows.length ? 'ready' : 'empty', seconds, rows,
    omitted: out.omitted.sort((a, b) => a.index - b.index) }
}
