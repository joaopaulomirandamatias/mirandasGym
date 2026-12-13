export const RECOVERY_SOURCES = ['offline', 'backup', 'serverCopy'];
const MAX_CANDIDATES = 4096;
const WORKOUT_ID = /^[A-Za-z0-9_.:|+-]{1,128}$/;
const BOOKKEEPING = new Set(['_ts', '_f', '_u', '_rev', '_wid', '_wids', '_unstamped', '_prior']);

function idOf(value) {
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && WORKOUT_ID.test(value) ? value : null;
}

function indexedWorkouts(state) {
  const workouts = new Map();
  if (!Array.isArray(state?.workouts)) return workouts;
  for (const workout of state.workouts) {
    const id = idOf(workout?.id);
    if (id !== null) workouts.set(id, workouts.has(id) ? null : workout);
  }
  return workouts;
}

// Capture the IDs from the request before stamping can fill fields back in. An ambiguous claim
// only disables measurement. It must never reject an otherwise valid training document.
export function recoveryCandidates(claims, incoming) {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
  const sources = Object.keys(claims);
  if (!sources.length || sources.some(source => !RECOVERY_SOURCES.includes(source))) return null;
  const marked = new Map();
  for (const source of sources) {
    const ids = claims[source];
    if (!Array.isArray(ids) || ids.length > MAX_CANDIDATES - marked.size) return null;
    for (const value of ids) {
      const id = idOf(value);
      if (id === null || marked.has(id)) return null;
      marked.set(id, source);
    }
  }
  if (!marked.size) return null;
  const workouts = indexedWorkouts(incoming);
  for (const id of marked.keys()) if (!workouts.get(id)) marked.delete(id);
  return marked.size ? marked : null;
}

function content(workout) {
  const { id, ...entry } = workout;
  return JSON.stringify(entry, (key, value) => {
    if (BOOKKEEPING.has(key)) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(field => [field, value[field]]));
  });
}

export function confirmedRecoveries(before, after, candidates) {
  if (!candidates) return [];
  const previous = indexedWorkouts(before);
  const current = indexedWorkouts(after);
  const results = new Map();
  for (const [id, source] of candidates) {
    const stored = current.get(id);
    const older = previous.get(id);
    if (!stored || older === null) continue;
    if (older && content(stored) === content(older)) continue;
    if (!results.has(source)) results.set(source, { source, added: 0, updated: 0 });
    results.get(source)[older ? 'updated' : 'added']++;
  }
  return [...results.values()];
}
