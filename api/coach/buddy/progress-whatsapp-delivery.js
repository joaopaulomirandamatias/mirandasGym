import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { reminderAllowedAt } from '../../reminder-policy.js';
import { allowedProgressDeliveryPeriods } from '../core/progress-delivery-access.js';
import {
  cadenceCoversPeriod, dueProgressPeriods, hasProgressWorkout, PROGRESS_PERIODS,
  validProgressDay, validProgressEpoch, validProgressZone,
} from '../core/progress-periods.js';
import { validWhatsAppMessageId, validWhatsAppRecipient } from './progress-whatsapp-transport.js';

const MAX_PER_TICK = 3;
const MAX_TRACKED_ATTEMPTS = 8;
const MAX_EARLY_STATUSES = 4;
const DIGEST = /^[0-9a-f]{64}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const STATUS_ORDER = { accepted: 0, sent: 1, failed: 2, delivered: 3, read: 4 };
const noAttempts = () => ({ week: null, month: null });
const isDigest = value => typeof value === 'string' && DIGEST.test(value);

function validAttempt(attempt) {
  if (!attempt || !validProgressEpoch(attempt.at) || !isDigest(attempt.address)) return false;
  if (Object.hasOwn(attempt, 'key') && !isDigest(attempt.key)) return false;
  if (Object.hasOwn(attempt, 'receiptScope') && !isDigest(attempt.receiptScope)) return false;
  if (Object.hasOwn(attempt, 'receiptGeneration') && !isDigest(attempt.receiptGeneration)) return false;
  if (attempt.message === null) return attempt.status === 'ambiguous' || attempt.status === 'rejected';
  return isDigest(attempt.message) && Object.hasOwn(STATUS_ORDER, attempt.status);
}

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  const saved = JSON.parse(raw);
  if (saved?.version !== 1 || !Array.isArray(saved.accounts)) throw new Error('Invalid Buddy WhatsApp delivery store');
  const accounts = new Map(saved.accounts);
  if (accounts.size !== saved.accounts.length || [...accounts].some(([uid, row]) =>
    typeof uid !== 'string' || !ACCOUNT.test(uid) || !row ||
    !PROGRESS_PERIODS.every(period => row.attemptedThrough?.[period] === null || validProgressDay(row.attemptedThrough?.[period])) ||
    !Array.isArray(row.attempts) || row.attempts.length > MAX_TRACKED_ATTEMPTS || !row.attempts.every(validAttempt))) {
    throw new Error('Invalid Buddy WhatsApp delivery records');
  }
  return accounts;
}

function statusOf(value) {
  if (typeof value !== 'string') return null;
  const status = value.toLowerCase();
  if (status === 'rejected') return 'failed';
  return status !== 'accepted' && Object.hasOwn(STATUS_ORDER, status) ? status : null;
}

// Delivery proof outranks failure, while a delayed sent receipt cannot undo either.
const advance = (previous, next) => STATUS_ORDER[next] > STATUS_ORDER[previous] ? next : previous;

function deliveryEvidence(status) {
  if (status === 'read' || status === 'delivered') return 'delivered';
  return status === 'failed' || status === 'rejected' ? status : null;
}

export function createBuddyProgressWhatsAppDelivery({
  dataDir, digestKey, userIds, destinationFor, readState, readSummary, deliver, receiptScope,
  now = Date.now, enabled = () => false, allowMonth = () => true, onError = () => {}, onDelivery = () => {},
}) {
  if (!(typeof digestKey === 'string' || Buffer.isBuffer(digestKey)) || Buffer.byteLength(digestKey) < 16 ||
      (receiptScope != null && !isDigest(receiptScope))) {
    throw new TypeError('Buddy WhatsApp delivery digest key missing');
  }
  const file = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const digest = (purpose, value) => createHmac('sha256', digestKey)
    .update(JSON.stringify(['buddy-progress-whatsapp-delivery', purpose, value])).digest('hex');
  let state;
  let dispatching = false;
  let inFlight;
  const accounts = () => state ??= load(file);

  function commit(uid, row) {
    const next = new Map(accounts());
    if (row) next.set(uid, row);
    else if (!next.delete(uid)) return;
    atomicWrite(file, JSON.stringify({ version: 1, accounts: [...next] }), 0o600);
    state = next;
  }

  function observe(uid, attempt, status, periods) {
    if (!attempt.key || !status) return;
    try {
      void Promise.resolve(onDelivery(uid, {
        attemptKey: attempt.key, status,
        ...(periods && { periods }),
        ...(attempt.message && { messageKey: attempt.message }),
      })).catch(() => {});
    } catch { /* Observation never decides whether a reminder is sent or a receipt is accepted. */ }
  }

  function stopFlight(uid) {
    if (!inFlight || inFlight.uid !== uid) return;
    const { controller } = inFlight;
    inFlight = null;
    controller.abort();
  }

  function invalidate(uid, { preserveAttempts = false } = {}) {
    if (preserveAttempts) {
      if (inFlight?.uid === uid) {
        let authorized = false;
        try { authorized = inFlight.stillAuthorized(); }
        finally { if (!authorized) stopFlight(uid); }
      }
      return;
    }
    stopFlight(uid);
    const row = accounts().get(uid);
    if (row?.attempts.length) commit(uid, { ...row, attempts: [] });
  }

  function removeUser(uid) {
    stopFlight(uid);
    commit(uid, null);
  }

  function currentDestination(uid, { forReceipt = false } = {}) {
    if (!forReceipt && !enabled()) return null;
    const destination = destinationFor(uid, { forReceipt });
    return validWhatsAppRecipient(destination?.to) && validProgressZone(destination.timeZone) && isDigest(destination.receiptGeneration)
      ? { ...destination, address: digest('destination', destination.to) } : null;
  }

  function sendPreferenceUnchanged(current, previous, periods) {
    return current?.address === previous.address && current.receiptGeneration === previous.receiptGeneration &&
      current.timeZone === previous.timeZone && periods.every(({ period }) =>
        cadenceCoversPeriod(current.cadence, period) && current.since?.[period] === previous.since?.[period]);
  }

  async function send(uid, destination, periods, previous, at) {
    const current = currentDestination(uid);
    const eligible = allowedProgressDeliveryPeriods(periods, uid, allowMonth);
    if (!eligible.length || !sendPreferenceUnchanged(current, destination, eligible)) return false;
    const attemptedThrough = { ...(previous?.attemptedThrough ?? noAttempts()) };
    for (const { period, through } of eligible) attemptedThrough[period] = through;
    // Consume these periods before the request. An interrupted process leaves an ambiguous
    // attempt behind, so a restart cannot send a possibly accepted summary again.
    const attempt = { key: randomBytes(32).toString('hex'), at, address: current.address, message: null, status: 'ambiguous',
      receiptGeneration: current.receiptGeneration,
      ...(receiptScope ? { receiptScope } : {}) };
    const attempts = [...(previous?.attempts ?? []), attempt].slice(-MAX_TRACKED_ATTEMPTS);
    commit(uid, { attemptedThrough, attempts });

    const controller = new AbortController();
    const stillAuthorized = () => sendPreferenceUnchanged(currentDestination(uid), current, eligible);
    const flight = { uid, attempt, controller, stillAuthorized, early: new Map() };
    inFlight = flight;
    observe(uid, attempt, 'attempted', eligible.map(({ period, start, through }) => ({ period, start, through })));
    let result;
    try { result = await deliver({ to: current.to }, { signal: controller.signal }); }
    catch { onError('send'); }
    finally { if (inFlight === flight) inFlight = null; }

    try {
      const row = accounts().get(uid);
      if (controller.signal.aborted || !row?.attempts.includes(attempt) || !stillAuthorized()) return true;

      let receipt;
      if (result?.outcome === 'accepted' && validWhatsAppMessageId(result.messageId)) {
        const message = digest('message', result.messageId);
        receipt = { ...attempt, message, status: flight.early.get(message) ?? 'accepted' };
      } else if (result?.outcome === 'rejected') {
        receipt = { ...attempt, status: 'rejected' };
      }
      if (receipt) {
        commit(uid, { ...row, attempts: row.attempts.map(item => item === attempt ? receipt : item) });
        if (receipt.message) observe(uid, receipt, 'accepted');
        observe(uid, receipt, deliveryEvidence(receipt.status));
      }
    } catch { onError('store'); }
    return true;
  }

  function prepare(uid) {
    if (typeof uid !== 'string' || !ACCOUNT.test(uid)) return false;
    const destination = currentDestination(uid);
    if (!destination) return false;
    const row = accounts().get(uid);
    const attemptedThrough = row?.attemptedThrough;
    const preference = { ...destination, attemptedThrough };
    const summary = (readSummary || readState)(uid);
    if (!summary || !allowedProgressDeliveryPeriods(dueProgressPeriods(preference, summary, now()), uid, allowMonth).length) return false;
    const profile = readSummary ? readState(uid) : summary;
    const at = now();
    if (!profile || !reminderAllowedAt(profile, at, destination.timeZone)) return false;
    const periods = dueProgressPeriods(preference, profile, at).filter(period => hasProgressWorkout(profile, period));
    return periods.length ? send(uid, destination, periods, row, at) : false;
  }

  function onStatus(event) {
    const { messageId, status, from } = event || {};
    if (!validWhatsAppMessageId(messageId) || (from !== undefined && !validWhatsAppRecipient(from))) return false;
    const update = statusOf(status);
    if (!update) return false;
    const message = digest('message', messageId);
    const address = from === undefined ? null : digest('destination', from);
    try {
      let found = false;
      let target;
      for (const [uid, row] of accounts()) {
        for (const attempt of row.attempts) {
          if (attempt.message !== message) continue;
          found = true;
          // A predecessor without a saved generation cannot prove uninterrupted consent for this receipt.
          if (!attempt.receiptGeneration || (address && address !== attempt.address) ||
              (attempt.receiptScope && attempt.receiptScope !== receiptScope)) continue;
          if (target) return false;
          target = { uid, row, attempt };
        }
      }
      if (target) {
        const { uid, row, attempt } = target;
        const destination = currentDestination(uid, { forReceipt: true });
        if (destination?.address !== attempt.address || destination.receiptGeneration !== attempt.receiptGeneration) return false;
        const status = advance(attempt.status, update);
        if (status !== attempt.status) {
          const receipt = { ...attempt, status };
          commit(uid, { ...row, attempts: row.attempts.map(item => item === attempt ? receipt : item) });
          const evidence = deliveryEvidence(status);
          if (evidence !== deliveryEvidence(attempt.status)) observe(uid, receipt, evidence);
        }
        return true;
      }

      // A provider callback can beat its HTTP acknowledgement. Hold only a few candidate
      // IDs in memory for the phone being sent to, then retain only the acknowledged ID.
      if (!enabled() || found || !address || address !== inFlight?.attempt.address ||
          (inFlight.early.size >= MAX_EARLY_STATUSES && !inFlight.early.has(message))) return false;
      inFlight.early.set(message, advance(inFlight.early.get(message) ?? 'accepted', update));
      return true;
    } catch { throw new Error('Buddy WhatsApp receipt storage unavailable'); }
  }

  async function tick() {
    if (!enabled() || dispatching) return;
    dispatching = true;
    try {
      accounts();
      let sent = 0;
      for (const uid of userIds()) {
        if (sent >= MAX_PER_TICK || !enabled()) break;
        try { if (await prepare(uid)) sent++; }
        catch { onError('store'); }
      }
    } catch { onError('store'); }
    finally { dispatching = false; }
  }

  return { tick, onStatus, invalidate, removeUser };
}
