const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = 30 * 24 * HOUR_MS;
const COMPLETION_MS = 15 * 60 * 1000;
const FLUSH_MS = 15 * 1000;
const MIN_SAMPLE = 3;
const METHODS = ['password', 'passkey', 'oidc'];
const hour = at => Math.floor(at / HOUR_MS) * HOUR_MS;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const validPair = pair => count(pair?.eligible) && count(pair.completed) && pair.completed <= pair.eligible;
const empty = () => ({ eligible: 0, completed: 0 });
const visible = value => value === 0 || value >= MIN_SAMPLE;
const canShow = ({ eligible, completed }) => eligible >= MIN_SAMPLE && visible(completed) && visible(eligible - completed);
const noChange = () => {};

function bucketsOf(db) {
  const metrics = db.registrationMetrics;
  return metrics?.v === 1 && isObject(metrics.buckets) ? metrics.buckets : null;
}

export function createRegistrationMetrics({ database, persist, now = Date.now, schedule = setTimeout,
  cancel = clearTimeout, onError = noChange }) {
  // A handle belongs to an existing server-side auth ceremony. Neither it nor the ceremony's
  // request data is stored with the hourly counters.
  const pending = new WeakMap();
  let timer = null;
  let failed = false;
  let prunedFrom;

  function saved() {
    if (timer !== null) cancel(timer);
    timer = null;
    failed = false;
  }

  function queueFlush() {
    if (timer !== null) return;
    timer = schedule(() => {
      timer = null;
      try { persist(); saved(); }
      catch {
        if (!failed) onError();
        failed = true;
        queueFlush();
      }
    }, FLUSH_MS);
    timer?.unref?.();
  }

  function beforeSave() {
    const buckets = bucketsOf(database());
    if (!buckets) return;
    const from = hour(now() - COMPLETION_MS) - WINDOW_MS;
    if (from === prunedFrom) return;
    prunedFrom = from;
    for (const key of Object.keys(buckets)) {
      if (Number(key) < from) delete buckets[key];
    }
  }

  function begin(method) {
    if (!METHODS.includes(method)) return null;
    const db = database();
    db.registrationMetrics ??= { v: 1, buckets: {} };
    const buckets = bucketsOf(db);
    if (!buckets) return null;
    const started = now();
    const bucket = buckets[hour(started)] ??= {};
    if (!isObject(bucket)) return null;
    const pair = bucket[method] ??= empty();
    if (!validPair(pair) || pair.eligible === Number.MAX_SAFE_INTEGER) return null;
    pair.eligible++;
    const handle = {};
    pending.set(handle, { started, pair });
    queueFlush();
    return handle;
  }

  function update(handle, field, delta) {
    const entry = pending.get(handle);
    if (!entry) return noChange;
    pending.delete(handle);
    const elapsed = now() - entry.started;
    if (elapsed < 0 || elapsed >= COMPLETION_MS || entry.pair.completed >= entry.pair.eligible) return noChange;
    entry.pair[field] += delta;
    queueFlush();
    let reverted = false;
    return () => {
      if (reverted) return;
      reverted = true;
      entry.pair[field] -= delta;
      queueFlush();
    };
  }

  function report(at = now()) {
    const through = hour(at - COMPLETION_MS);
    const from = through - WINDOW_MS;
    const methods = Object.fromEntries(METHODS.map(method => [method, empty()]));
    for (const [key, bucket] of Object.entries(bucketsOf(database()) ?? {})) {
      const start = Number(key);
      if (!Number.isSafeInteger(start) || start % HOUR_MS || start < from || start >= through) continue;
      for (const method of METHODS) {
        const pair = bucket?.[method];
        if (!validPair(pair)) continue;
        methods[method].eligible += pair.eligible;
        methods[method].completed += pair.completed;
      }
    }
    const observed = Object.entries(methods).filter(([, pair]) => pair.eligible > 0);
    const total = empty();
    for (const [, pair] of observed) {
      total.eligible += pair.eligible;
      total.completed += pair.completed;
    }
    return { from, through, total: validPair(total) && canShow(total) ? total : null,
      methods: observed.length && observed.every(([, pair]) => validPair(pair) && canShow(pair))
        ? Object.fromEntries(observed) : null };
  }

  return { begin, complete: handle => update(handle, 'completed', 1), exclude: handle => update(handle, 'eligible', -1),
    report, beforeSave, saved, storageFailed: () => failed };
}
