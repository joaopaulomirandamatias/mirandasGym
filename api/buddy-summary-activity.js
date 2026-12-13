import { createHmac } from 'node:crypto';

const DAY_MS = 86_400_000;
const WINDOW_MS = 30 * DAY_MS;
const FLUSH_MS = 15_000;
const MIN_ACCOUNTS = 3;
const FIELDS = {
  'weekly-report': 'weeklyReaders',
  'monthly-report': 'monthlyReaders',
  'next-workout-start': 'nextWorkoutStarters',
};
const EVENTS = Object.keys(FIELDS);
const utcDay = at => Math.floor(at / DAY_MS) * DAY_MS;
const validDay = value => Number.isSafeInteger(value) && value >= 0 && value % DAY_MS === 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const marker = /^[A-Za-z0-9_-]{43}$/;

export const isBuddySummaryEvent = event => typeof event === 'string' && Object.hasOwn(FIELDS, event);

export function createBuddySummaryActivity({ database, secret, persist, now = Date.now, onError = () => {},
  schedule = setTimeout, cancel = clearTimeout, idle = setInterval }) {
  let timer = null;
  let failed = false;
  let prunedFrom;

  function ledgers() {
    const entry = database().buddySummaryActivity;
    if (entry?.v !== 1 || !object(entry.ledgers) || EVENTS.some(event => !object(entry.ledgers[event]))) return null;
    return entry.ledgers;
  }

  function keyFor(event, uid) {
    return createHmac('sha256', secret).update('budboost-summary-activity:v1\0').update(event).update('\0')
      .update(uid).digest('base64url');
  }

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
    const store = ledgers();
    const from = utcDay(now()) - WINDOW_MS;
    if (!store || from === prunedFrom) return false;
    prunedFrom = from;
    let changed = false;
    for (const event of EVENTS) {
      for (const [key, dates] of Object.entries(store[event])) {
        const kept = marker.test(key) && Array.isArray(dates)
          ? [...new Set(dates.filter(day => validDay(day) && day >= from))].sort((a, b) => b - a).slice(0, 2)
          : [];
        if (kept.length && kept.length === dates.length && kept.every((day, i) => dates[i] === day)) continue;
        if (kept.length) store[event][key] = kept;
        else delete store[event][key];
        changed = true;
      }
    }
    return changed;
  }

  function record(event, uid) {
    if (!isBuddySummaryEvent(event) || typeof uid !== 'string' || !uid) return false;
    database().buddySummaryActivity ??= { v: 1, ledgers: Object.fromEntries(EVENTS.map(name => [name, {}])) };
    const store = ledgers();
    if (!store) return false;
    const key = keyFor(event, uid);
    const day = utcDay(now());
    const previous = Array.isArray(store[event][key]) ? store[event][key] : [];
    if (previous.includes(day)) return true;
    // Today is excluded from the report. Keep the preceding seen day so a visit today does not
    // replace a qualifying visit on a day that already closed.
    store[event][key] = [day, ...previous.filter(date => validDay(date) && date >= day - WINDOW_MS)]
      .sort((a, b) => b - a).slice(0, 2);
    queueFlush();
    return true;
  }

  function removeUser(uid) {
    const store = ledgers();
    if (!store) return;
    for (const event of EVENTS) delete store[event][keyFor(event, uid)];
    // The account-deletion transaction persists this alongside the rest of the account changes.
  }

  function report(at = now()) {
    const through = utcDay(at);
    const from = through - WINDOW_MS;
    const store = ledgers();
    const fields = EVENTS.map(event => {
      const count = Object.entries(store?.[event] ?? {}).filter(([key, days]) =>
        marker.test(key) && Array.isArray(days) && days.some(day => validDay(day) && day >= from && day < through)).length;
      return [FIELDS[event], count >= MIN_ACCOUNTS ? count : null];
    });
    return { from, through, ...Object.fromEntries(fields) };
  }

  // Expired markers are pruned on writes and also on a quiet instance.
  idle(() => { if (beforeSave()) queueFlush(); }, 3_600_000)?.unref?.();

  return { record, report, removeUser, beforeSave, saved,
    storageFailed: () => failed || (database().buddySummaryActivity != null && !ledgers()) };
}
