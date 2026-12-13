import { syncFingerprint } from './sync-changes.js'

const KEY = 'budboost_sync_recovery_v1'
const KINDS = ['backup', 'serverCopy', 'offline']
const TRACKED = [...KINDS, 'pending']
const MAX_IDS = 4096
const MAX_BODY_BYTES = 5 * 1024 * 1024
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && /^[A-Za-z0-9_.:|+-]{1,128}$/.test(id))
const workoutsOf = state => Array.isArray(state?.workouts) ? state.workouts : []
const workoutMap = state => new Map(workoutsOf(state).filter(w => validId(w?.id)).map(w => [String(w.id), w]))
const sameScope = (a, b) => a?.uid === b.uid && a.server === b.server

export function recoveryWorkoutIds(state) {
  return [...workoutMap(state).values()].map(workout => workout.id)
}

function workoutContent(workout) {
  return JSON.stringify(workout, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().filter(key => !['_ts', '_f', '_u'].includes(key)).map(key => [key, value[key]]))
  })
}

export function changedRecoveryWorkouts(next, previous) {
  if (next?.workouts === previous?.workouts) return []
  const before = workoutMap(previous)
  const ids = []
  for (const [key, workout] of workoutMap(next)) {
    const prior = before.get(key)
    try {
      if (prior !== workout && (!prior || workoutContent(prior) !== workoutContent(workout))) ids.push(workout.id)
    } catch { /* A row that cannot be compared contributes no recovery hint. */ }
  }
  return ids
}

export function pendingRecoveryWorkouts(state, fingerprint) {
  if (!fingerprint?.w || typeof fingerprint.w !== 'object' || Array.isArray(fingerprint.w)) return null
  try {
    const current = syncFingerprint({ workouts: workoutsOf(state) }).w
    return recoveryWorkoutIds(state).filter(id => Object.hasOwn(current, id) &&
      (!Object.hasOwn(fingerprint.w, id) || current[id] !== fingerprint.w[id]))
  } catch { return null }
}

export function earlierServerCopy(base, state, rev) {
  if (!Number.isSafeInteger(base?.rev) || !Number.isSafeInteger(rev) || rev < 0) return false
  return !state ? base.rev > 0 : rev < base.rev || (rev === base.rev && !!base.wid && !!state._wid && base.wid !== state._wid)
}

// A local hint for the next upload. The server independently checks what changed. This record
// binds to one profile and server, so a new pairing never inherits the preceding one's marks.
export function createSyncRecovery(storage) {
  let cached = null
  let seen
  const tab = Math.random().toString(36).slice(2)
  let turn = 0

  function read(scope) {
    if (!scope?.uid || !scope.server) return null
    try {
      const raw = storage().getItem(KEY)
      if (raw !== seen) {
        seen = raw
        cached = null
        cached = JSON.parse(raw)
      }
    } catch { /* Keep the in-memory marks on this run if storage is unavailable. */ }
    return sameScope(cached, scope) ? cached : null
  }

  function write(record) {
    cached = record
    try {
      const raw = JSON.stringify(record)
      storage().setItem(KEY, raw)
      seen = raw
    } catch { /* At worst the next run sends the workout without this hint. */ }
  }

  const empty = scope => ({ uid: scope.uid, server: scope.server, offline: false, marks: {} })
  const rows = (record, kind) => {
    const marks = record?.marks?.[kind]
    return Array.isArray(marks) ? marks.filter(mark => validId(mark?.id) && typeof mark.ticket === 'string') : []
  }

  function withMarks(record, kind, ids) {
    if (!ids.length) return record
    const marks = new Map(rows(record, kind).map(mark => [String(mark.id), mark]))
    const ticket = `${tab}.${++turn}`
    for (const id of ids) {
      if (!validId(id)) continue
      marks.delete(String(id))
      marks.set(String(id), { id, ticket })
    }
    return { ...record, marks: { ...record.marks, [kind]: [...marks.values()].slice(-MAX_IDS) } }
  }

  function mark(scope, kind, ids) {
    if (!scope?.uid || !scope.server || !ids.length) return
    const record = read(scope) ?? empty(scope)
    write(withMarks(record, kind, ids))
  }

  function edit(scope, ids) {
    if (!scope?.uid || !scope.server || !ids.length) return
    let record = withMarks(read(scope) ?? empty(scope), 'pending', ids)
    if (record.offline) record = withMarks(record, 'offline', ids)
    write(record)
  }

  function disconnected(scope, ids) {
    if (!scope?.uid || !scope.server) return
    const record = read(scope) ?? empty(scope)
    const pending = ids ?? rows(record, 'pending').map(mark => mark.id)
    if (!record.offline || pending.length) write(withMarks({ ...record, offline: true }, 'offline', pending))
  }

  function connected(scope) {
    const record = read(scope)
    if (record?.offline) write({ ...record, offline: false })
  }

  function capture(scope, state) {
    const record = read(scope)
    if (!record?.marks) return null
    const attempted = Object.fromEntries(TRACKED.map(kind => [kind, rows(record, kind)]))
    if (TRACKED.every(kind => attempted[kind].length === 0)) return null
    if (!KINDS.some(kind => attempted[kind].length > 0)) return { attempted }
    const available = workoutMap(state)
    const used = new Set()
    const recovery = {}
    for (const kind of KINDS) {
      for (const mark of [...attempted[kind]].reverse()) {
        if (used.size >= MAX_IDS) break
        const key = String(mark.id)
        if (used.has(key) || !available.has(key)) continue
        used.add(key)
        const selected = recovery[kind] ??= []
        selected.push(available.get(key).id)
      }
    }
    return { attempted, recovery: used.size ? recovery : undefined }
  }

  function acknowledge(scope, capture) {
    const record = read(scope)
    if (!record || !capture) return
    const marks = {}
    for (const kind of TRACKED) {
      const sent = new Map(capture.attempted[kind].map(mark => [String(mark.id), mark.ticket]))
      marks[kind] = rows(record, kind).filter(mark => sent.get(String(mark.id)) !== mark.ticket)
    }
    write({ ...record, marks })
  }

  function forget(scope) {
    if (!read(scope)) return
    cached = null
    try { storage().removeItem(KEY); seen = null } catch { /* The next session cannot use another scope's marks. */ }
  }

  return { mark, edit, disconnected, connected, capture, acknowledge, forget }
}

export function recoveryRequestBody(body, recovery) {
  const plain = JSON.stringify(body)
  if (!recovery || typeof TextEncoder !== 'function') return plain
  const suffix = `,"recovery":${JSON.stringify(recovery)}}`
  if (plain.length + suffix.length - 1 > MAX_BODY_BYTES) return plain
  const amended = plain.slice(0, -1) + suffix
  try { return new TextEncoder().encode(amended).byteLength <= MAX_BODY_BYTES ? amended : plain }
  catch { return plain }
}
