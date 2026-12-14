import { entryKey, inUnitOf, mergeDeletions, workoutWasDeleted } from './sync-merge.js'

const DB = 'budboost-workout-recovery'
const STORE = 'snapshots'
const empty = () => ({ generation: 0, revision: 0, cutoff: 0, stamp: 0, activeStamp: 0, active: null, workouts: [], retired: [] })
const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const stampOf = value => Number.isFinite(value) && value > 0
const validId = id => nonempty(id) || Number.isInteger(id)
const legacyStart = value => Number.isFinite(value) || (nonempty(value) && Number.isFinite(Number(value)))
export const webRecoveryWorkout = value => record(value) && (value.id != null ? validId(value.id)
  : /^\d{4}-\d{2}-\d{2}$/.test(value.d) && legacyStart(value.start))
const idOf = value => entryKey('workouts', value)
const draftKey = value => value.id ?? value.editingWorkoutId
const draftId = value => String(draftKey(value))
const unitOf = value => value === 'kg' || value === 'lb' ? value : undefined
const scopeKey = scope => nonempty(scope?.uid) && nonempty(scope?.server) ? JSON.stringify([scope.uid, scope.server]) : null
const entriesOf = value => Object.entries(value ?? {})
const hasDeletions = value => entriesOf(value).length > 0

function snapshotOf(value) {
  if (!record(value)) return null
  const { stamp, active, workouts, retiredIds = [], retiredAt, workoutDeletions, unit } = value
  if (!stampOf(stamp) || (active !== null && (!record(active) || !validId(draftKey(active)))) || !Array.isArray(workouts) || !workouts.every(webRecoveryWorkout) ||
      !Array.isArray(retiredIds) || !retiredIds.every(validId)) return null
  if (new Set(workouts.map(idOf)).size !== workouts.length) return null
  const ids = [...new Set(retiredIds.map(String))]
  const dates = Object.fromEntries(ids.filter(id => Object.hasOwn(retiredAt ?? {}, id) && stampOf(retiredAt[id]) && retiredAt[id] <= stamp)
    .map(id => [id, retiredAt[id]]))
  if (workoutDeletions !== undefined && (!record(workoutDeletions) ||
      !entriesOf(workoutDeletions).every(([id, at]) => nonempty(id) && Number.isFinite(at) && Math.abs(at) > 0 && Math.abs(at) <= stamp))) return null
  return structuredClone({ stamp, active, workouts, retiredIds: ids, retiredAt: dates,
    ...(hasDeletions(workoutDeletions) ? { workoutDeletions } : {}), ...(unitOf(unit) ? { unit } : {}) })
}

function equal(left, right) {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, i) => equal(item, right[i]))
  }
  if (!record(left) || !record(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && equal(left[key], right[key]))
}

function sameWorkout(left, right) {
  if (!left || !right) return left === right
  if (left.id == null || right.id == null) return equal(left, right)
  return idOf(left) === idOf(right) && equal(left, { ...right, id: left.id })
}

function publicSnapshot(row) {
  if (!row.active && !row.workouts.length && !row.retired.length && !hasDeletions(row.workoutDeletions)) return null
  return { stamp: row.stamp, active: row.active, workouts: row.workouts.map(item => item.workout), retiredIds: row.retired.map(([id]) => id),
    ...(row.retired.length ? { retiredAt: Object.fromEntries(row.retired) } : {}),
    ...(hasDeletions(row.workoutDeletions) ? { workoutDeletions: row.workoutDeletions } : {}), ...(row.unit ? { unit: row.unit } : {}) }
}

function open(factory) {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB, 1)
    let blocked = false
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE) }
    request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result) }
    request.onerror = () => reject(request.error)
    request.onblocked = () => { blocked = true; reject(new Error('Workout recovery database is blocked')) }
  })
}

// Run get and put in the same live IDB transaction across tabs. Its completion, rather than the
// put request's success, confirms that the browser committed the new record.
function transaction(db, key, mode, apply) {
  return new Promise((resolve, reject) => {
    const tx = mode === 'readwrite' ? db.transaction(STORE, mode, { durability: 'strict' }) : db.transaction(STORE, mode)
    const store = tx.objectStore(STORE)
    let result, error
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(error || tx.error || new Error('Workout recovery transaction aborted'))
    const request = store.get(key)
    request.onsuccess = () => {
      try {
        const { value, next } = apply(request.result ?? empty())
        result = value
        if (next) store.put(next, key)
      } catch (failure) { error = failure; tx.abort() }
    }
  })
}

function sameContent(copy, row) {
  const retired = new Map(row.retired)
  const workouts = new Map(row.workouts.map(({ workout: item }) => [idOf(item), item]))
  const activeMatches = copy.active?.id != null && row.active?.id != null
    ? sameWorkout(copy.active, row.active) : equal(copy.active, row.active)
  return activeMatches && copy.workouts.every(item => sameWorkout(item, workouts.get(idOf(item)))) &&
    entriesOf(copy.workoutDeletions).every(([id, at]) => row.workoutDeletions?.[id] === at) &&
    copy.retiredIds.every(id => retired.has(id) && retired.get(id) >= (Object.hasOwn(copy.retiredAt, id) ? copy.retiredAt[id] : 0))
}

function openedAt(value, stamp, { includeEdit = true } = {}) {
  const times = includeEdit ? [value.reopenedAt, value.editingStartedAt] : [value.reopenedAt]
  return Math.max(0, ...times.filter(time => stampOf(time) && time <= stamp))
}

function merge(row, snapshot) {
  const unit = row.unit ?? snapshot.unit
  const copy = unit && snapshot.unit && snapshot.unit !== unit ? inUnitOf(snapshot, { unit }) : snapshot
  if (copy.stamp <= row.cutoff) return { copy, next: row }

  const workoutDeletions = mergeDeletions({ workouts: row.workoutDeletions }, { workouts: copy.workoutDeletions })?.workouts
  const workouts = new Map(row.workouts.filter(({ workout }) => !workoutWasDeleted(workout, workoutDeletions))
    .map(item => [idOf(item.workout), item]))
  const previouslyRetired = new Map(row.retired)
  const retired = new Map(row.retired)
  for (const id of copy.retiredIds) {
    const previous = retired.get(id) || 0
    const stamp = Object.hasOwn(copy.retiredAt, id) ? copy.retiredAt[id] : previous || copy.stamp
    retired.set(id, Math.max(previous, stamp))
  }
  for (const item of copy.workouts) {
    const id = idOf(item)
    if (workoutWasDeleted(item, workoutDeletions)) continue
    const previous = workouts.get(id)
    const mark = workoutDeletions?.[id]
    const restoresDeleted = mark > 0 || (mark < 0 && copy.workoutDeletions?.[id] === mark)
    // A workout acknowledged or discarded in another tab must not be inserted again by a stale tab.
    if (!previous && !restoresDeleted && previouslyRetired.has(id) && retired.get(id) <= previouslyRetired.get(id)) continue
    if (!previous || copy.stamp > previous.stamp) workouts.set(id, { stamp: copy.stamp, workout: item })
    if (!retired.has(id)) retired.set(id, copy.stamp)
  }

  let { active, activeStamp } = row
  const stillActive = (draft, stamp) => openedAt(draft, stamp) > (retired.get(draftId(draft)) ?? -1)
  if (active && !stillActive(active, activeStamp)) {
    active = null
    activeStamp = Math.max(activeStamp, copy.stamp)
  }
  if (copy.active && stillActive(copy.active, copy.stamp) && copy.stamp > row.activeStamp) {
    active = copy.active
    activeStamp = copy.stamp
    // Reopening after automatic completion undoes the last finish. Editing a completed workout
    // keeps its saved version alongside the draft until the edit is confirmed.
    const id = draftId(active)
    if ((workouts.get(id)?.stamp ?? Infinity) < openedAt(active, activeStamp, { includeEdit: false })) workouts.delete(id)
  }
  const next = { ...row, activeStamp, active, workouts: [...workouts.values()], retired: [...retired],
    ...(hasDeletions(workoutDeletions) ? { workoutDeletions } : {}), ...(unit ? { unit } : {}) }
  if (equal(next, row)) return { copy, next: row }
  return { copy, next: { ...next, stamp: Math.max(row.stamp, copy.stamp), revision: row.revision + 1 } }
}

/** Browser-only emergency copy of workout records, scoped to a verified account and its server. */
export function createWebWorkoutRecovery({ idb } = {}) {
  let connection
  let queued = Promise.resolve()
  const observed = new Map()

  async function database() {
    const factory = idb === undefined ? globalThis.indexedDB : idb
    if (!factory) return null
    if (!connection) {
      connection = open(factory).then(db => {
        db.onversionchange = () => { db.close(); connection = null }
        return db
      }).catch(error => { connection = null; throw error })
    }
    return connection
  }

  // Ordered invocation in this app, even when opening IndexedDB or finishing another write.
  function run(key, mode, unavailable, apply) {
    if (key === null) return Promise.resolve(unavailable)
    const operation = queued.then(async () => {
      const db = await database()
      return db ? transaction(db, key, mode, apply) : unavailable
    })
    queued = operation.catch(() => {})
    return operation
  }

  const versionOf = key => observed.get(key) ?? { generation: 0, revision: 0 }
  const observe = (key, row) => observed.set(key, { generation: row.generation, revision: row.revision })

  return {
    async read(scope) {
      const key = scopeKey(scope)
      const row = await run(key, 'readonly', null, value => ({ value }))
      if (!row) return null
      observe(key, row)
      return publicSnapshot(row)
    },
    async write(scope, snapshot) {
      const key = scopeKey(scope)
      const input = snapshotOf(snapshot)
      if (!input) return false
      const result = await run(key, 'readwrite', null, row => {
        if (row.generation !== versionOf(key).generation) return { value: null }
        const { copy, next } = merge(row, input)
        return { value: { row: next, copy }, next: next === row ? null : next }
      })
      if (!result || !sameContent(result.copy, result.row)) return false
      // A write can merge another tab's data that the caller has never read. That data cannot
      // be cleared as though it had already gone into the caller's normal saved profile.
      if (result.row.workouts.length === input.workouts.length &&
        entriesOf(result.row.workoutDeletions).length === entriesOf(input.workoutDeletions).length) observe(key, result.row)
      return true
    },
    async clear(scope, throughStamp = Infinity) {
      const key = scopeKey(scope)
      if (throughStamp !== Infinity && !stampOf(throughStamp)) return false
      return run(key, 'readwrite', false, row => {
        const known = versionOf(key)
        if (row.generation !== known.generation) return { value: false }
        if (throughStamp === Infinity) return { value: true, next: { ...empty(), generation: row.generation + 1 } }
        if (row.stamp > throughStamp ||
          ((row.active || row.workouts.length || hasDeletions(row.workoutDeletions)) && row.revision > known.revision)) return { value: false }
        if (row.cutoff >= throughStamp && !row.active && !row.workouts.length) return { value: true }
        const next = { ...row, cutoff: Math.max(row.cutoff, throughStamp), active: null, workouts: [],
          activeStamp: Math.max(row.activeStamp, throughStamp), revision: row.revision + 1 }
        return { value: true, next }
      })
    },
  }
}
