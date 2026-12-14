export const FREE_DAILY_EXERCISE_LIMIT = 2;

const list = value => Array.isArray(value) ? value : [];
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validWorkoutDay(day) {
  if (typeof day !== 'string' || !ISO_DAY.test(day)) return false;
  const noon = new Date(day + 'T12:00:00Z');
  return Number.isFinite(noon.getTime()) && noon.toISOString().slice(0, 10) === day;
}

function completedWorkUnits(set) {
  // Match isWarmupRow and hasCompletedWork in frontend/src/lib/workout-model.js.
  if (!record(set)) return 0;
  const phase = set.phase;
  const warmup = phase == null || phase === '' ? set.warmup === true
    : typeof phase === 'string' && ['warmup', 'warm-up', 'warm_up'].includes(phase.trim().toLowerCase());
  if (warmup) return 0;
  const sides = set.sides;
  if (sides && typeof sides === 'object' && sides.L && sides.R) {
    return Number(sides.L.done === true) + Number(sides.R.done === true);
  }
  return Number(set.done === true);
}

const hasCompletedExerciseWork = entry => list(entry?.sets).some(completedWorkUnits);

export function hasCompletedWorkoutWork(workout) {
  return list(workout?.entries).some(hasCompletedExerciseWork);
}

function canonicalExerciseId(value, canonicalId) {
  // Trainer operations accept nonnegative integer IDs as well as strings.
  const id = Number.isInteger(value) && value >= 0 ? String(value) : value;
  if (typeof id !== 'string' || !id) return null;
  const canonical = canonicalId(id);
  return typeof canonical === 'string' && canonical ? canonical : id;
}

function addCompletedExercises(ids, workout, canonicalId) {
  for (const entry of list(workout.entries)) {
    if (!hasCompletedExerciseWork(entry)) continue;
    const id = canonicalExerciseId(entry?.id, canonicalId);
    if (id) ids.add(id);
  }
}

export function completedWorkoutExerciseIds(workout, canonicalId) {
  const ids = new Set();
  addCompletedExercises(ids, workout, canonicalId);
  return ids;
}

function requireWorkoutQuota(canonicalId, limit) {
  if (typeof canonicalId !== 'function' || !Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError('Workout quota requires a canonical exercise ID lookup and a valid limit.');
  }
}

function exercisesByDay(workouts, canonicalId) {
  const days = new Map();
  for (const workout of list(workouts)) {
    if (!validWorkoutDay(workout?.d)) continue;
    const ids = days.get(workout.d) ?? new Set();
    addCompletedExercises(ids, workout, canonicalId);
    if (ids.size) days.set(workout.d, ids);
  }
  return days;
}

/** The recorded quota on a single civil day, including exercises retained from an older plan. */
export function dailyWorkoutUsage(workouts, date, { canonicalId, limit = FREE_DAILY_EXERCISE_LIMIT } = {}) {
  if (!validWorkoutDay(date)) return null;
  requireWorkoutQuota(canonicalId, limit);
  const ids = new Set();
  for (const workout of list(workouts)) {
    if (workout?.d === date) addCompletedExercises(ids, workout, canonicalId);
  }
  return { date, used: ids.size, limit, remaining: Math.max(0, limit - ids.size) };
}

/**
 * Check resolved workout snapshots before a write. Each exercise counts once on its stored
 * calendar date. Validate any new dates at the write boundary; old undated rows stay untouched.
 * Pass the catalogue's canonical ID lookup so legacy aliases count as the same exercise.
 */
export function workoutQuotaConflicts(previousWorkouts, nextWorkouts, { canonicalId, limit = FREE_DAILY_EXERCISE_LIMIT } = {}) {
  requireWorkoutQuota(canonicalId, limit);
  const over = [...exercisesByDay(nextWorkouts, canonicalId)].filter(([, ids]) => ids.size > limit);
  if (!over.length) return [];
  const previous = exercisesByDay(previousWorkouts, canonicalId);
  const conflicts = [];
  for (const [date, ids] of over) {
    const existing = previous.get(date);
    const addedExerciseIds = [...ids].filter(id => !existing?.has(id)).sort();
    if (addedExerciseIds.length) conflicts.push({ date, count: ids.size, limit, addedExerciseIds });
  }
  return conflicts.sort((a, b) => a.date.localeCompare(b.date));
}

function completedUnitsByExercise(workout, canonicalId) {
  const totals = new Map();
  for (const entry of list(workout.entries)) {
    const units = list(entry?.sets).reduce((sum, set) => sum + completedWorkUnits(set), 0);
    if (!units) continue;
    const id = canonicalExerciseId(entry?.id, canonicalId);
    totals.set(id, (totals.get(id) ?? 0) + units);
  }
  return totals;
}

// The sync protocol uses a stable workout ID, or the stored date and start for legacy rows.
const legacyKeyPart = value => value !== null && typeof value === 'object' ? '' : String(value);

export function workoutAccessKey(workout) {
  const id = workout.id;
  return typeof id === 'string' || Number.isInteger(id) ? id : `${legacyKeyPart(workout.d)}|${legacyKeyPart(workout.start)}`;
}

/** Resolve the submitted workouts that introduced completed exercises on each over-quota date. */
export function quotaConflictWorkoutIds(workouts, conflicts, canonicalId) {
  const dates = new Map(conflicts.map(({ date, addedExerciseIds }) =>
    [date, { exercises: new Set(addedExerciseIds), ids: new Set() }]));
  for (const workout of list(workouts)) {
    const conflict = dates.get(workout?.d);
    if (conflict && [...completedWorkoutExerciseIds(workout, canonicalId)].some(id => conflict.exercises.has(id))) {
      conflict.ids.add(workoutAccessKey(workout));
    }
  }
  return new Map([...dates].map(([date, { ids }]) => [date, [...ids]]));
}

/**
 * Report writes that need a real calendar date. An old undated workout can still be corrected
 * or removed. It needs a date when the stored date changes or an exercise gains completed work.
 * The caller passes whole resolved workout arrays. An absent list is the empty history.
 */
export function workoutDateConflicts(previousWorkouts, nextWorkouts, { canonicalId } = {}) {
  if (typeof canonicalId !== 'function') throw new TypeError('Workout date validation requires a canonical exercise ID lookup.');

  const next = list(nextWorkouts).filter(record);
  if (next.every(workout => validWorkoutDay(workout.d))) return [];

  const previous = new Map();
  for (const workout of list(previousWorkouts).filter(record).reverse()) {
    const key = workoutAccessKey(workout);
    const matching = previous.get(key) ?? [];
    matching.push(workout);
    previous.set(key, matching);
  }
  const conflicts = [];
  for (const workout of next) {
    const workoutId = workoutAccessKey(workout);
    // One stored row can justify only one candidate, even if IDs in an old backup repeat.
    const existing = previous.get(workoutId)?.pop();
    if (validWorkoutDay(workout.d)) continue;
    if (!existing) conflicts.push({ workoutId, reason: 'new-workout' });
    else if (JSON.stringify(workout.d) !== JSON.stringify(existing.d)) conflicts.push({ workoutId, reason: 'date-changed' });
    else {
      const before = completedUnitsByExercise(existing, canonicalId);
      const after = completedUnitsByExercise(workout, canonicalId);
      if ([...after].some(([id, units]) => units > (before.get(id) ?? 0))) {
        conflicts.push({ workoutId, reason: 'new-completed-work' });
      }
    }
  }
  return conflicts;
}
