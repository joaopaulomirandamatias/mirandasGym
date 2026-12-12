import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { browserDeviceId, reminderAllowedAt, reminderQuietStartsWithin } from '../../reminder-policy.js';
import { weekKeyOf, weekStartOf } from '../core/streak.js';

const CADENCES = new Set(['off', 'weekly', 'monthly', 'both']);
const FREQUENCY = { week: 'weekly', month: 'monthly' };
const PERIODS = ['week', 'month'];
const OFF = { cadence: 'off', deviceId: null, timeZone: null };
const FIELDS = new Set(Object.keys(OFF));
const DAY_MS = 86_400_000;
const DELIVERY_HOUR = 18;
const MAX_PER_TICK = 20;
const MAX_TTL = 300;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

const hasCadence = (cadence, period) => cadence === FREQUENCY[period] || cadence === 'both';
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const utc = day => Date.parse(`${day}T00:00:00Z`);
const addDays = (day, count) => iso(utc(day) + count * DAY_MS);
const validDay = day => typeof day === 'string' && ISO_DAY.test(day) &&
  Number.isFinite(utc(day)) && iso(utc(day)) === day;

const formatters = new Map();
function formatterFor(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 128 || !IANA_ZONE.test(timeZone)) return null;
  if (!formatters.has(timeZone)) {
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
      });
    } catch { return null; }
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value);
    formatters.set(timeZone, formatter);
  }
  return formatters.get(timeZone);
}

function localTime(formatter, at) {
  const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function closedPeriod(period, day, profile) {
  const closedOn = period === 'week' ? weekKeyOf(day, weekStartOf(profile)) : day.slice(0, 7) + '-01';
  const month = new Date(utc(closedOn));
  const start = period === 'week' ? addDays(closedOn, -7) : iso(month.setUTCMonth(month.getUTCMonth() - 1));
  return { period, closedOn, start, through: addDays(closedOn, -1) };
}

function eligiblePeriod({ period, closedOn, start }, local, prefs, formatter) {
  if (!hasCadence(prefs.cadence, period)) return false;
  if (local.day > addDays(closedOn, 1) || (local.day === closedOn && local.hour < DELIVERY_HOUR)) return false;
  if (localTime(formatter, prefs.since[period]).day >= closedOn) return false;
  return !prefs.attemptedThrough[period] || prefs.attemptedThrough[period] < start;
}

function settingsOf(record = OFF) {
  const { cadence, deviceId, timeZone } = record;
  return { cadence, deviceId, timeZone };
}

function requestedSettings(body) {
  if (!body || Array.isArray(body) || !CADENCES.has(body.cadence) || Object.keys(body).some(field => !FIELDS.has(field))) return null;
  if (body.cadence === 'off') return OFF;
  const { cadence, deviceId, timeZone } = body;
  if (!browserDeviceId(deviceId) || !formatterFor(timeZone)) return null;
  return { cadence, deviceId, timeZone };
}

const validEpoch = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  const stored = JSON.parse(raw);
  if (stored?.version !== 1 || !Array.isArray(stored.accounts)) throw new Error('Invalid Buddy progress notice store');
  const accounts = new Map();
  for (const record of stored.accounts) {
    if (!record || typeof record.uid !== 'string' || !record.uid || accounts.has(record.uid) ||
        (record.cadence === 'off' && (record.deviceId !== null || record.timeZone !== null)) ||
        !requestedSettings(settingsOf(record)) || !PERIODS.every(period =>
          (hasCadence(record.cadence, period) ? validEpoch(record.since?.[period]) : record.since?.[period] === null) &&
          (record.attemptedThrough?.[period] === null || validDay(record.attemptedThrough?.[period])))) {
      throw new Error('Invalid Buddy progress notice account');
    }
    accounts.set(record.uid, record);
  }
  return accounts;
}

const noReceipts = () => ({ week: null, month: null });

function nextPreference(uid, previous, requested, at) {
  const since = Object.fromEntries(PERIODS.map(period => [
    period, hasCadence(requested.cadence, period) ? previous?.since[period] ?? at : null,
  ]));
  return { uid, ...requested, since, attemptedThrough: previous?.attemptedThrough ?? noReceipts() };
}

function deliveryTtl(profile, at, zone) {
  if (!profile || !reminderAllowedAt(profile, at, zone)) return 0;
  return reminderQuietStartsWithin(profile, at, MAX_TTL, zone) ?? MAX_TTL;
}

function payloadFor({ period, start }) {
  return {
    kind: 'buddy-progress', period, start, tag: `budboost-buddy-progress-${period}-${start}`,
    title: 'BudBoost', body: 'Seu resumo do Buddy está disponível.',
  };
}

/** Periodic private push. All persistence and transport are tied to the authenticated account. */
export function createBuddyProgressNotices({
  dataDir, json, readBody, readSession, userById, readState, readSummary, browserTarget, sendPush,
  now = Date.now, enabled = () => true, onError = () => {},
}) {
  const file = path.join(dataDir, 'buddy-progress-notices.json');
  let storage;
  let dispatching = false;
  const accounts = () => storage ??= load(file);
  const accountActive = uid => {
    const user = userById(uid);
    return !!user && !user.disabled;
  };
  const hasBrowser = ({ uid, deviceId }) => browserTarget(uid, deviceId) === deviceId;

  function commit(next) {
    atomicWrite(file, JSON.stringify({ version: 1, accounts: [...next.values()] }), 0o600);
    storage = next;
  }

  function owner(req, res) {
    if (!enabled()) { json(res, 404, { code: 'buddy-progress-unavailable' }); return null; }
    const uid = readSession(req)?.id;
    if (!uid || !accountActive(uid)) { json(res, 401, { error: 'not signed in' }); return null; }
    return uid;
  }

  function unavailable(res) {
    onError('store');
    return json(res, 503, { code: 'buddy-progress-unavailable' });
  }

  const routes = {
    'GET /api/buddy/progress/notifications': async (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      try { return json(res, 200, settingsOf(accounts().get(uid))); }
      catch { return unavailable(res); }
    },
    'PUT /api/buddy/progress/notifications': async (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      const request = requestedSettings(await readBody(req, { limit: 1024 }));
      const current = owner(req, res);
      if (!current) return;
      if (current !== uid) return json(res, 401, { error: 'not signed in' });
      if (!request) return json(res, 400, { code: 'buddy-progress-preference-invalid' });
      if (request.cadence !== 'off' && !hasBrowser({ uid, deviceId: request.deviceId })) {
        return json(res, 409, { code: 'buddy-progress-subscription-required' });
      }
      try {
        const next = new Map(accounts());
        const previous = next.get(uid);
        const record = nextPreference(uid, previous, request, now());
        if (record.cadence === 'off' && PERIODS.every(period => record.attemptedThrough[period] === null)) {
          if (next.delete(uid)) commit(next);
        } else if (JSON.stringify(previous) !== JSON.stringify(record)) {
          next.set(uid, record);
          commit(next);
        }
        return json(res, 200, settingsOf(record));
      } catch { return unavailable(res); }
    },
  };

  function prepare(preference, at) {
    const { cadence, uid, timeZone } = preference;
    if (cadence === 'off' || !accountActive(uid) || !hasBrowser(preference)) return null;
    const formatter = formatterFor(timeZone);
    const local = localTime(formatter, at);
    const summary = (readSummary || readState)(uid);
    const due = PERIODS.map(period => closedPeriod(period, local.day, summary))
      .filter(period => eligiblePeriod(period, local, preference, formatter));
    if (!due.length) return null;
    const profile = readSummary ? readState(uid) : summary;
    if (!Array.isArray(profile?.workouts) || !profile.workouts.length || !deliveryTtl(profile, at, timeZone)) return null;
    const periods = due.filter(({ start, through }) =>
      profile.workouts.some(workout => validDay(workout?.d) && workout.d >= start && workout.d <= through));
    if (!periods.length) return null;

    const attemptedThrough = { ...preference.attemptedThrough };
    for (const period of periods) attemptedThrough[period.period] = period.through;
    // If both periods close together, one push opens the week and consumes both attempts.
    return { record: { ...preference, attemptedThrough }, payload: payloadFor(periods[0]) };
  }

  async function tick() {
    if (!enabled() || dispatching) return;
    dispatching = true;
    try {
      const next = new Map(accounts());
      const deliveries = [];
      const at = now();
      for (const preference of next.values()) {
        if (deliveries.length >= MAX_PER_TICK) break;
        try {
          const candidate = prepare(preference, at);
          if (!candidate) continue;
          deliveries.push(candidate);
          next.set(preference.uid, candidate.record);
        } catch { onError('prepare'); }
      }
      if (!deliveries.length) return;
      // Write before transport. A timeout can hide a provider acceptance, so this service does
      // not retry uncertain attempts after a restart. The summary stays available in the app.
      commit(next);
      await Promise.allSettled(deliveries.map(async ({ record, payload }) => {
        try {
          const { uid, deviceId, timeZone } = record;
          if (!enabled() || accounts().get(uid) !== record || !accountActive(uid) || !hasBrowser(record)) return;
          const ttl = deliveryTtl(readState(uid), now(), timeZone);
          if (ttl > 0) await sendPush(uid, payload, deviceId, ttl);
        } catch { onError('send'); }
      }));
    } catch { onError('store'); }
    finally { dispatching = false; }
  }

  function removeUser(uid) {
    const next = new Map(accounts());
    if (next.delete(uid)) commit(next);
  }

  return { routes, tick, removeUser };
}
