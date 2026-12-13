import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { browserDeviceId, reminderAllowedAt, reminderQuietStartsWithin } from '../../reminder-policy.js';
import { allowedProgressDeliveryPeriods } from '../core/progress-delivery-access.js';
import {
  cadenceCoversPeriod as hasCadence, dueProgressPeriods, hasProgressWorkout, PROGRESS_PERIODS as PERIODS,
  validProgressDay as validDay, validProgressEpoch as validEpoch, validProgressZone,
} from '../core/progress-periods.js';

const CADENCES = new Set(['off', 'weekly', 'monthly', 'both']);
const OFF = { cadence: 'off', deviceId: null, timeZone: null };
const FIELDS = new Set(Object.keys(OFF));
const MAX_PER_TICK = 20;
const MAX_TTL = 300;

function settingsOf(record = OFF) {
  const { cadence, deviceId, timeZone } = record;
  return { cadence, deviceId, timeZone };
}

function requestedSettings(body) {
  if (!body || Array.isArray(body) || !CADENCES.has(body.cadence) || Object.keys(body).some(field => !FIELDS.has(field))) return null;
  if (body.cadence === 'off') return OFF;
  const { cadence, deviceId, timeZone } = body;
  if (!browserDeviceId(deviceId) || !validProgressZone(timeZone)) return null;
  return { cadence, deviceId, timeZone };
}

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

function claimPeriods(preference, periods) {
  const attemptedThrough = { ...preference.attemptedThrough };
  for (const { period, through } of periods) attemptedThrough[period] = through;
  return { ...preference, attemptedThrough };
}

/** Periodic private push. All persistence and transport are tied to the authenticated account. */
export function createBuddyProgressNotices({
  dataDir, json, readBody, readSession, userById, readState, readSummary, browserTarget, sendPush,
  now = Date.now, enabled = () => true, allowMonth = () => true, onError = () => {},
  onDelivery = () => {}, onOptOut = () => {},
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
  function observe(callback, ...args) {
    try { callback(...args); } catch { onError('metrics'); }
  }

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
        if (record.cadence === 'off' && previous && previous.cadence !== 'off') observe(onOptOut, uid);
        return json(res, 200, settingsOf(record));
      } catch { return unavailable(res); }
    },
  };

  function prepare(preference, at) {
    const { cadence, uid, timeZone } = preference;
    if (cadence === 'off' || !accountActive(uid) || !hasBrowser(preference)) return null;
    const summary = (readSummary || readState)(uid);
    const due = allowedProgressDeliveryPeriods(dueProgressPeriods(preference, summary, at), uid, allowMonth);
    if (!due.length) return null;
    const profile = readSummary ? readState(uid) : summary;
    if (!Array.isArray(profile?.workouts) || !profile.workouts.length || !deliveryTtl(profile, at, timeZone)) return null;
    const periods = allowedProgressDeliveryPeriods(due.filter(period => hasProgressWorkout(profile, period)), uid, allowMonth);
    return periods.length ? { preference, periods, record: claimPeriods(preference, periods) } : null;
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
      // Claim the batch before calling the provider. A lost acknowledgement must never
      // result in a repeat after restart.
      commit(next);
      await Promise.allSettled(deliveries.map(async ({ preference, periods, record }) => {
        try {
          const { uid, deviceId, timeZone } = preference;
          if (!enabled() || accounts().get(uid) !== record || !accountActive(uid) || !hasBrowser(record)) return;
          const ttl = deliveryTtl(readState(uid), now(), timeZone);
          const eligible = allowedProgressDeliveryPeriods(periods, uid, allowMonth);
          if (eligible.length !== periods.length) {
            // The monthly request has not been sent. Keep only the eligible claim.
            const corrected = new Map(accounts());
            corrected.set(uid, claimPeriods(preference, eligible));
            commit(corrected);
          }
          if (ttl > 0 && eligible.length) {
            const { period, start } = eligible[0];
            const attemptKey = period + ':' + start;
            observe(onDelivery, uid, { attemptKey, periods: eligible, status: 'attempted' });
            if (await sendPush(uid, payloadFor(eligible[0]), deviceId, ttl) === true) {
              observe(onDelivery, uid, { attemptKey, status: 'accepted' });
            }
          }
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
