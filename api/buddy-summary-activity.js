import { createHmac } from 'node:crypto';
import { hasCompletedWorkoutWork, validWorkoutDay } from './coach/core/workout-access.js';

const DAY_MS = 86_400_000;
const WINDOW_MS = 30 * DAY_MS;
const FOLLOW_UP_MS = 7 * DAY_MS;
const OPENING_WINDOW_MS = WINDOW_MS + FOLLOW_UP_MS;
const MAX_OPENING_DAYS = OPENING_WINDOW_MS / DAY_MS + 1;
const OPENING = 'summary-opening';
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
const validOpeningDays = dates => Array.isArray(dates) && dates.length <= MAX_OPENING_DAYS && dates.every(validDay);
const workoutInstant = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : null;

function returnedAfterOpening(workouts, day) {
  const from = day + DAY_MS;
  const through = from + FOLLOW_UP_MS;
  return workouts.some(workout => {
    if (!validWorkoutDay(workout?.d)) return false;
    const start = workoutInstant(workout.start);
    const end = workoutInstant(workout.end);
    if ((workout.start != null && start === null) || (workout.end != null && end === null)) return false;
    const at = end ?? start;
    return at !== null && at >= from && at < through && (start === null || start <= at) &&
      hasCompletedWorkoutWork(workout);
  });
}

function pruneDates(ledger, from, limit) {
  let changed = false;
  for (const [key, dates] of Object.entries(ledger)) {
    const kept = marker.test(key) && Array.isArray(dates)
      ? [...new Set(dates.filter(day => validDay(day) && day >= from))].sort((a, b) => b - a).slice(0, limit)
      : [];
    if (kept.length && kept.length === dates.length && kept.every((day, i) => day === dates[i])) continue;
    if (kept.length) ledger[key] = kept;
    else delete ledger[key];
    changed = true;
  }
  return changed;
}

function rememberDay(ledger, key, day, window, limit) {
  const previous = Array.isArray(ledger[key]) ? ledger[key] : [];
  if (previous.includes(day)) return false;
  ledger[key] = [day, ...previous.filter(date => validDay(date) && date >= day - window)]
    .sort((a, b) => b - a).slice(0, limit);
  return true;
}

export const isBuddySummaryEvent = event => typeof event === 'string' && Object.hasOwn(FIELDS, event);

export function createBuddySummaryActivity({ database, secret, persist, now = Date.now, onError = () => {},
  accounts = () => [], readWorkouts = async () => [],
  schedule = setTimeout, cancel = clearTimeout, idle = setInterval }) {
  let timer = null;
  let failed = false;
  let prunedFrom;
  const followThroughReads = new Map();

  function ledgers() {
    const entry = database().buddySummaryActivity;
    if (entry?.v !== 1 || !object(entry.ledgers) || EVENTS.some(event => !object(entry.ledgers[event]))) return null;
    return entry.ledgers;
  }

  function keyFor(event, uid) {
    return createHmac('sha256', secret).update('budboost-summary-activity:v1\0').update(event).update('\0')
      .update(uid).digest('base64url');
  }

  function openingLedger() {
    const entry = database().buddySummaryActivity;
    if (!entry || !Object.hasOwn(entry, 'openings')) return {};
    return object(entry.openings) && Object.entries(entry.openings).every(([key, dates]) =>
      marker.test(key) && validOpeningDays(dates)) ? entry.openings : null;
  }

  function availableOpenings() {
    if (failed || (database().buddySummaryActivity != null && !ledgers())) return null;
    return openingLedger();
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
    const entry = database().buddySummaryActivity;
    const from = utcDay(now()) - WINDOW_MS;
    if (entry?.v !== 1 || from === prunedFrom) return false;
    prunedFrom = from;
    let changed = false;
    const store = ledgers();
    if (store) for (const event of EVENTS) if (pruneDates(store[event], from, 2)) changed = true;
    const openings = entry.openings;
    if (object(openings) && pruneDates(openings, from - FOLLOW_UP_MS, MAX_OPENING_DAYS)) changed = true;
    return changed;
  }

  function record(event, uid) {
    if (!isBuddySummaryEvent(event) || typeof uid !== 'string' || !uid) return false;
    database().buddySummaryActivity ??= { v: 1, ledgers: Object.fromEntries(EVENTS.map(name => [name, {}])) };
    const store = ledgers();
    if (!store) return false;
    const key = keyFor(event, uid);
    const day = utcDay(now());
    // Today is excluded from the report. Keep the preceding seen day so a visit today does not
    // replace a qualifying visit on a day that already closed.
    let changed = rememberDay(store[event], key, day, WINDOW_MS, 2);
    if (event === 'weekly-report' || event === 'monthly-report') {
      const entry = database().buddySummaryActivity;
      if (!Object.hasOwn(entry, 'openings')) entry.openings = {};
      const openingKey = keyFor(OPENING, uid);
      const openings = entry.openings;
      if (object(openings) && (!Object.hasOwn(openings, openingKey) || validOpeningDays(openings[openingKey])) &&
          rememberDay(openings, openingKey, day, OPENING_WINDOW_MS, MAX_OPENING_DAYS)) changed = true;
    }
    if (changed) queueFlush();
    return true;
  }

  function removeUser(uid) {
    const entry = database().buddySummaryActivity;
    if (entry?.v !== 1) return;
    const store = ledgers();
    if (store) for (const event of EVENTS) delete store[event][keyFor(event, uid)];
    const openings = entry.openings;
    if (object(openings)) delete openings[keyFor(OPENING, uid)];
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

  const currentAccounts = () => new Set(accounts().filter(uid => typeof uid === 'string' && uid));

  async function measureFollowThrough(through) {
    const from = through - WINDOW_MS;
    const hidden = partial => ({ report: { from, through, eligible: null, returned: null }, partial });
    try {
      const openings = availableOpenings();
      if (!openings) return hidden(true);
      if (Object.keys(openings).length < MIN_ACCOUNTS) return hidden(false);
      const candidates = [];
      for (const uid of currentAccounts()) {
        const key = keyFor(OPENING, uid);
        const days = openings[key]?.filter(day => day >= from && day < through);
        if (days?.length) candidates.push({ uid, key, day: Math.min(...days) });
      }
      if (candidates.length < MIN_ACCOUNTS) return hidden(false);

      for (const candidate of candidates) {
        try {
          const workouts = await readWorkouts(candidate.uid);
          candidate.returned = returnedAfterOpening(workouts, candidate.day);
        } catch { candidate.failed = true; }
      }

      // Deletion can happen while any profile read is in flight. Check both the live accounts
      // and the opening marker so a removed account cannot affect the result or reveal a failure.
      const latest = availableOpenings();
      if (!latest) return hidden(true);
      const living = currentAccounts();
      const eligible = candidates.filter(({ uid, key, day }) => living.has(uid) && latest[key]?.includes(day));
      if (eligible.some(row => row.failed)) return hidden(true);
      if (eligible.length < MIN_ACCOUNTS) return hidden(false);
      const returned = eligible.filter(row => row.returned).length;
      const remaining = eligible.length - returned;
      if ((returned > 0 && returned < MIN_ACCOUNTS) || (remaining > 0 && remaining < MIN_ACCOUNTS)) return hidden(false);
      return { report: { from, through, eligible: eligible.length, returned }, partial: false };
    } catch { return hidden(true); }
  }

  function followThrough(at = now()) {
    const through = utcDay(at) - FOLLOW_UP_MS;
    if (!followThroughReads.has(through)) {
      followThroughReads.set(through, measureFollowThrough(through).finally(() => followThroughReads.delete(through)));
    }
    return followThroughReads.get(through);
  }

  // Expired markers are pruned on writes and also on a quiet instance.
  idle(() => { if (beforeSave()) queueFlush(); }, 3_600_000)?.unref?.();

  return { record, report, followThrough, removeUser, beforeSave, saved, storageFailed: () => !availableOpenings() };
}
