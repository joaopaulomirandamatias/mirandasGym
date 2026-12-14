import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { normalizeEmail } from '../../password.js';
import { reminderAllowedAt } from '../../reminder-policy.js';
import { allowedProgressDeliveryPeriods } from '../core/progress-delivery-access.js';
import {
  cadenceCoversPeriod, dueProgressPeriods, hasProgressWorkout, PROGRESS_PERIODS,
  validProgressDay, validProgressEpoch, validProgressZone,
} from '../core/progress-periods.js';
import { progressReportPeriods } from '../core/progress-report-periods.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const IDEMPOTENCY_WINDOW = 24 * 60 * MINUTE;
const RETRY_DELAYS = [MINUTE, 5 * MINUTE, 30 * MINUTE];
const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;
const MAX_PER_TICK = 3;
const MAX_RECEIPTS = 4;
const PERIOD_COMBINATIONS = [['week'], ['month'], PROGRESS_PERIODS];
const RETRYABLE = new Set(['transient', 'rate-limited', 'invalid-response']);
const HMAC = /^[0-9a-f]{64}$/;
const MESSAGE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const STATUS_ORDER = { delivered: 0, failed: 1, bounced: 2, suppressed: 3 };
const CONSENT_TOKEN = /^[A-Za-z0-9_-]{22}$/;
const SUBJECT = 'Seu resumo do Buddy está disponível';
const CONTROL = /[\u0000-\u001f\u007f]/;
const noAttempts = () => ({ week: null, month: null });
const validMessageId = value => typeof value === 'string' && MESSAGE_ID.test(value);
const validDigest = value => typeof value === 'string' && HMAC.test(value);

function canonicalOrigin(origin) {
  const base = URL.parse(origin);
  if (base?.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new TypeError('HTTPS BudBoost email origin required');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base.href;
}

function messageOf(origin, { period, start }, totals) {
  const url = new URL(origin);
  url.hash = '/central?' + new URLSearchParams({ period, start });
  const details = totals ? `\n\nSeus registros somam ${totals.activeDays} ${totals.activeDays === 1 ? 'dia ativo' : 'dias ativos'} e ${totals.sessions} ${totals.sessions === 1 ? 'sessão' : 'sessões'}.` : '';
  return {
    subject: SUBJECT,
    text: `Seu resumo do Buddy já está disponível no BudBoost.${details}\n\nAbra Minha semana com Buddy\n${url.href}\n\nVocê pode desligar estes e-mails nas preferências do resumo.`,
  };
}

function validTotals(totals, { start, through, period }) {
  if (!totals || typeof totals !== 'object' || Array.isArray(totals) || Object.keys(totals).length !== 3) return false;
  const { activeDays, sessions, consent } = totals;
  const elapsedDays = (Date.parse(through) - Date.parse(start)) / DAY + 1;
  return typeof consent === 'string' && HMAC.test(consent) && Number.isInteger(elapsedDays) &&
    elapsedDays >= 1 && elapsedDays <= (period === 'week' ? 7 : 31) &&
    Number.isSafeInteger(activeDays) && activeDays >= 1 && activeDays <= elapsedDays &&
    Number.isSafeInteger(sessions) && sessions >= activeDays;
}

function totalsFor(profile, primary, consent) {
  if (!consent) return null;
  const { period, start, through } = primary;
  const report = progressReportPeriods(profile, { period, anchor: start, today: through });
  if (report?.range.from !== start || report.range.through !== through || report.range.to !== through) return null;
  const { activeDays, sessions } = report.totals;
  const totals = { activeDays, sessions, consent };
  return validTotals(totals, primary) ? totals : null;
}

function validJob(job) {
  return job && validDigest(job.address) && validDigest(job.idempotencyKey) &&
    typeof job.subject === 'string' && job.subject.length <= 256 &&
    typeof job.text === 'string' && job.text.length <= 2048 &&
    validProgressZone(job.timeZone) && validProgressEpoch(job.startedAt) && validProgressEpoch(job.nextAt) &&
    job.nextAt >= job.startedAt && Number.isInteger(job.attempts) && job.attempts >= 1 && job.attempts <= MAX_ATTEMPTS &&
    Array.isArray(job.periods) && job.periods.length > 0 && job.periods.length <= PROGRESS_PERIODS.length &&
    job.periods.every(row => row && PROGRESS_PERIODS.includes(row.period) && validProgressEpoch(row.since) &&
      validProgressDay(row.start) && validProgressDay(row.through) && row.start <= row.through) &&
    new Set(job.periods.map(row => row.period)).size === job.periods.length &&
    (!Object.hasOwn(job, 'trackReceipt') || job.trackReceipt === true) &&
    (!Object.hasOwn(job, 'senderFingerprint') || validDigest(job.senderFingerprint)) &&
    (!Object.hasOwn(job, 'receiptGeneration') || (job.trackReceipt === true && validDigest(job.receiptGeneration))) &&
    (!Object.hasOwn(job, 'totals') || validTotals(job.totals, job.periods[0]));
}

function validReceipt(receipt) {
  return receipt && validDigest(receipt.jobKey) && validDigest(receipt.messageHash) && Object.keys(receipt).length === 4 &&
    (receipt.status === 'accepted' ? receipt.occurredAt === null :
      typeof receipt.status === 'string' && Object.hasOwn(STATUS_ORDER, receipt.status) && validProgressEpoch(receipt.occurredAt));
}

function validReceipts(row) {
  if (!Object.hasOwn(row, 'receipts')) return true;
  const { receipts, pending } = row;
  return Array.isArray(receipts) && receipts.length <= MAX_RECEIPTS && receipts.every(validReceipt) &&
    new Set(receipts.map(receipt => receipt.jobKey)).size === receipts.length &&
    receipts.every(receipt => receipt.jobKey !== pending?.idempotencyKey);
}

function validAwaitingReceipts(row) {
  const { awaitingReceipts, pending } = row;
  if (awaitingReceipts === undefined) return true;
  if (!Array.isArray(awaitingReceipts) || awaitingReceipts.length > MAX_RECEIPTS) return false;
  const known = new Set(row.receipts?.map(receipt => receipt.jobKey));
  let previousPosition = -1;
  return awaitingReceipts.every((receipt, index) => {
    if (!receipt || Object.keys(receipt).length !== 2 || !validDigest(receipt.jobKey) ||
        !Number.isInteger(receipt.position) || receipt.position <= previousPosition ||
        receipt.position >= MAX_RECEIPTS || receipt.position > (row.receipts?.length ?? 0) + index ||
        known.has(receipt.jobKey) || receipt.jobKey === pending?.idempotencyKey) return false;
    previousPosition = receipt.position;
    known.add(receipt.jobKey);
    return true;
  });
}

function validAwaitingBindings(bindings) {
  return bindings === undefined || (Array.isArray(bindings) && bindings.length <= MAX_RECEIPTS &&
    bindings.every(item => Array.isArray(item) && item.length === 2 && item.every(validDigest)) &&
    new Map(bindings).size === bindings.length);
}

function receiptHistory(row) {
  const history = [...(row.receipts ?? [])];
  const awaiting = row.awaitingReceipts ?? [];
  // A rolled-back writer can add confirmed receipts while leaving this optional field untouched.
  if (history.length + awaiting.length > MAX_RECEIPTS) return history;
  const bindings = new Map(row.awaitingBindings);
  for (const { position, jobKey } of awaiting) {
    history.splice(position, 0, { jobKey, status: 'awaiting', binding: bindings.get(jobKey) });
  }
  return history;
}

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  const store = JSON.parse(raw);
  if (store?.version !== 1 || !Array.isArray(store.accounts)) throw new Error('Invalid Buddy progress email delivery store');
  const accounts = new Map(store.accounts);
  if (accounts.size !== store.accounts.length || [...accounts].some(([uid, row]) =>
    typeof uid !== 'string' || !uid || !row || !validReceipts(row) || !validAwaitingReceipts(row) ||
    !validAwaitingBindings(row.awaitingBindings) || !PROGRESS_PERIODS.every(period =>
      row.attemptedThrough?.[period] === null || validProgressDay(row.attemptedThrough?.[period])) ||
    (row.pending !== null && (!validJob(row.pending) || row.pending.periods.some(period =>
      row.attemptedThrough[period.period] !== period.through))))) {
    throw new Error('Invalid Buddy progress email delivery records');
  }
  return accounts;
}

function retryDelay(result, attempts) {
  if (!RETRYABLE.has(result?.outcome) || attempts >= MAX_ATTEMPTS || result.code === 'monthly-quota') return null;
  const providerDelay = Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs > 0 ? result.retryAfterMs : 0;
  if (result.code === 'daily-quota' && !providerDelay) return null;
  return Math.max(RETRY_DELAYS[attempts - 1], providerDelay);
}

// The queue stores attempted periods, a keyed destination fingerprint, and immutable copy.
// Optional counts are bound to the consent that existed when the first attempt was recorded.
export function createBuddyProgressEmailDelivery({
  dataDir, origin, sender, digestKey, userIds, destinationFor, accountExists = () => true, readState, readSummary, deliver,
  now = Date.now, enabled = () => true, allowMonth = () => true, receiptsEnabled = () => false,
  onDelivery = () => {}, onError = () => {},
}) {
  const base = canonicalOrigin(origin);
  if (!(typeof digestKey === 'string' || Buffer.isBuffer(digestKey)) || Buffer.byteLength(digestKey) < 16) {
    throw new TypeError('Buddy progress email delivery digest key missing');
  }
  const file = path.join(dataDir, 'buddy-progress-email-deliveries.json');
  let state;
  let dispatching = false;
  let inFlight;
  const accounts = () => state ??= load(file);
  const digest = (purpose, ...parts) => createHmac('sha256', digestKey)
    .update(JSON.stringify(['buddy-progress-email-delivery', purpose, ...parts])).digest('hex');

  function commit(uid, row) {
    const next = new Map(accounts());
    if (row) next.set(uid, row);
    else if (!next.delete(uid)) return;
    atomicWrite(file, JSON.stringify({ version: 1, accounts: [...next] }), 0o600);
    state = next;
  }

  function invalidate(uid, { keepPending = false, destination } = {}) {
    if (!keepPending && inFlight?.uid === uid) inFlight.controller.abort();
    const row = accounts().get(uid);
    if (!row) return;
    const pending = keepPending ? row.pending : null;
    const retained = receiptHistory(row).filter(receipt => receipt.status !== 'awaiting' || matchesAwaiting(uid, receipt, destination));
    const awaiting = retained.length - (row.receipts?.length ?? 0);
    if (pending !== row.pending || awaiting !== (row.awaitingReceipts?.length ?? 0) || awaiting !== (row.awaitingBindings?.length ?? 0)) {
      saveReceiptHistory(uid, { ...row, pending }, retained);
    }
  }

  function removeUser(uid) {
    if (inFlight?.uid === uid) inFlight.controller.abort();
    commit(uid, null);
  }

  function messageHash(uid, jobKey, messageId) {
    return digest('receipt-message', uid, jobKey, messageId.toLowerCase());
  }

  function trackDelivery(uid, attemptKey, status, { periods, messageId } = {}) {
    try {
      const messageKey = validMessageId(messageId) ? digest('metrics-message', uid, messageId.toLowerCase()) : null;
      const activity = { attemptKey, status, ...(periods ? { periods } : {}), ...(messageKey ? { messageKey } : {}) };
      void Promise.resolve(onDelivery(uid, activity)).catch(() => {});
    }
    catch { /* Delivery cannot depend on metrics. */ }
  }

  function saveReceiptHistory(uid, row, history) {
    const receipts = [], awaitingReceipts = [], awaitingBindings = [];
    for (const [position, receipt] of history.slice(-MAX_RECEIPTS).entries()) {
      if (receipt.status === 'awaiting') {
        awaitingReceipts.push({ jobKey: receipt.jobKey, position });
        if (receipt.binding) awaitingBindings.push([receipt.jobKey, receipt.binding]);
      }
      else receipts.push(receipt);
    }
    const next = { ...row, receipts };
    if (awaitingReceipts.length) next.awaitingReceipts = awaitingReceipts;
    else delete next.awaitingReceipts;
    // Keep proofs in a separate optional field so earlier versions can still read the journal.
    if (awaitingBindings.length) next.awaitingBindings = awaitingBindings;
    else delete next.awaitingBindings;
    commit(uid, next);
  }

  function finishWithReceipt(uid, row, receipt) {
    saveReceiptHistory(uid, { ...row, pending: null }, [...receiptHistory(row), receipt]);
  }

  function finishWithoutResponse(uid, row, destination) {
    const job = row.pending;
    const binding = job.trackReceipt && matchingJobDestination(uid, destination, job, { forReceipt: true })
      && awaitingPeriodBinding(uid, job.idempotencyKey, destination, job.periods.map(({ period }) => period), !!job.totals);
    if (binding) {
      // A late receipt needs the current consent, even after the stored message is discarded.
      finishWithReceipt(uid, row, { jobKey: job.idempotencyKey, status: 'awaiting', binding });
    } else commit(uid, { ...row, pending: null });
  }

  function onStatus(event) {
    const { jobKey, messageId, status, occurredAt } = event || {};
    if (!validDigest(jobKey) || !validMessageId(messageId) || typeof status !== 'string' ||
        !Object.hasOwn(STATUS_ORDER, status) || !validProgressEpoch(occurredAt)) return false;
    const deliveryStatus = status === 'delivered' ? 'delivered' : 'failed';

    for (const [uid, row] of accounts()) {
      const history = receiptHistory(row);
      const receipt = history.find(entry => entry.jobKey === jobKey);
      if (receipt) {
        if (!accountExists(uid)) return false;
        const hash = messageHash(uid, jobKey, messageId);
        if (receipt.status === 'awaiting') {
          if (!receipt.binding || !matchesAwaiting(uid, receipt, currentDestination(uid, { forReceipt: true }))) return false;
        } else if (receipt.messageHash !== hash) return false;
        // The provider timestamp takes precedence. Prefer adverse outcomes for a tie so
        // delivery is never inferred from the order in which webhooks happen to arrive.
        if (receipt.occurredAt != null && (occurredAt < receipt.occurredAt ||
            (occurredAt === receipt.occurredAt && STATUS_ORDER[status] <= STATUS_ORDER[receipt.status]))) return true;
        saveReceiptHistory(uid, row, history.map(entry =>
          entry === receipt ? { jobKey, messageHash: hash, status, occurredAt } : entry));
        trackDelivery(uid, jobKey, deliveryStatus, { messageId });
        return true;
      }
      if (row.pending?.trackReceipt === true && row.pending.idempotencyKey === jobKey && canonicalJob(uid, row.pending)) {
        if (!matchingJobDestination(uid, currentDestination(uid, { forReceipt: true }), row.pending, { forReceipt: true })) return false;
        const hash = messageHash(uid, jobKey, messageId);
        finishWithReceipt(uid, row, { jobKey, messageHash: hash, status, occurredAt });
        trackDelivery(uid, jobKey, deliveryStatus, { messageId });
        return true;
      }
    }
    return false;
  }

  function currentDestination(uid, { forReceipt = false } = {}) {
    if (!forReceipt && !enabled()) return null;
    const destination = destinationFor(uid, { forReceipt });
    const rawEmail = destination?.email;
    const email = typeof rawEmail === 'string' && !CONTROL.test(rawEmail) ? normalizeEmail(rawEmail) : null;
    if (!email || !validProgressZone(destination.timeZone)) return null;
    const consent = destination.totalsConsent;
    const totalsConsent = typeof consent === 'string' && CONSENT_TOKEN.test(consent) ? digest('totals-consent', uid, consent) : null;
    return { ...destination, email, address: digest('address', email), totalsConsent };
  }

  function matchingDestination(destination, job) {
    return destination?.address === job.address && destination.timeZone === job.timeZone &&
      (!job.totals || destination.totalsConsent === job.totals.consent) &&
      job.periods.every(({ period, since }) => cadenceCoversPeriod(destination.cadence, period) && destination.since?.[period] === since);
  }

  function generationBinding(uid, jobKey, generation) {
    return validDigest(generation) ? digest('receipt-generation', uid, jobKey, generation) : null;
  }

  function matchingJobDestination(uid, destination, job, { forReceipt = false } = {}) {
    if (!matchingDestination(destination, job)) return false;
    if (job.receiptGeneration) return job.receiptGeneration === generationBinding(uid, job.idempotencyKey, destination.receiptGeneration);
    return !forReceipt || (validProgressEpoch(destination.verifiedAt) && destination.verifiedAt < job.startedAt);
  }

  function legacyAwaitingBinding(uid, jobKey, destination) {
    if (!validDigest(destination?.receiptGeneration)) return null;
    const { receiptGeneration, address, cadence, timeZone, since, totalsConsent } = destination;
    return digest('receipt-awaiting-binding', uid, jobKey, receiptGeneration, address, cadence, timeZone,
      since?.week ?? null, since?.month ?? null, totalsConsent);
  }

  function awaitingPeriodBinding(uid, jobKey, destination, periods, withTotals) {
    if (!validDigest(destination?.receiptGeneration)) return null;
    const { receiptGeneration, address, timeZone, since, cadence, totalsConsent } = destination;
    if ((withTotals && !totalsConsent) || periods.some(period =>
      !cadenceCoversPeriod(cadence, period) || !validProgressEpoch(since?.[period]))) return null;
    const commitments = PROGRESS_PERIODS.map(period => periods.includes(period) ? since[period] : null);
    return digest('receipt-awaiting-period-binding', uid, jobKey, receiptGeneration, address, timeZone,
      commitments, withTotals ? totalsConsent : null);
  }

  function matchesAwaiting(uid, { jobKey, binding }, destination) {
    if (!binding || !destination) return false;
    if (binding === legacyAwaitingBinding(uid, jobKey, destination)) return true;
    // Each proof binds one of three period combinations and whether the original message included totals.
    return PERIOD_COMBINATIONS.some(periods => binding === awaitingPeriodBinding(uid, jobKey, destination, periods, false) ||
      (destination.totalsConsent && binding === awaitingPeriodBinding(uid, jobKey, destination, periods, true)));
  }

  function recheckDestination(uid) {
    const destination = currentDestination(uid);
    const pending = accounts().get(uid)?.pending;
    invalidate(uid, { keepPending: !!destination && (!pending || matchingJobDestination(uid, destination, pending)), destination });
  }

  function deliveryKey(uid, job) {
    const totals = job.totals;
    const details = totals ? [totals.activeDays, totals.sessions, totals.consent] : [];
    if (job.trackReceipt === true) details.push('track-receipt');
    return digest('idempotency', uid, job.address, job.startedAt, job.timeZone, job.periods, job.subject, job.text, ...details);
  }

  function senderFingerprint(uid, jobKey) {
    return typeof sender === 'string' && sender ? digest('sender-envelope', uid, jobKey, sender) : null;
  }

  function canonicalJob(uid, job) {
    const { subject, text } = messageOf(base, job.periods[0], job.totals);
    return job.subject === subject && job.text === text && job.idempotencyKey === deliveryKey(uid, job);
  }

  function withinRetryWindow(job, at) {
    return job.attempts < MAX_ATTEMPTS && at < job.startedAt + IDEMPOTENCY_WINDOW;
  }

  function jobAllowed(uid, job) {
    return allowedProgressDeliveryPeriods(job.periods, uid, allowMonth).length === job.periods.length;
  }

  function newJob(uid, destination, profile, periods, at) {
    const { address, timeZone, since } = destination;
    const totals = totalsFor(profile, periods[0], destination.totalsConsent);
    const job = {
      address, timeZone, startedAt: at,
      periods: periods.map(({ period, start, through }) => ({ period, start, through, since: since[period] })),
      ...(totals ? { totals } : {}),
      ...(receiptsEnabled() === true ? { trackReceipt: true } : {}),
      ...messageOf(base, periods[0], totals),
      attempts: 0,
      nextAt: at,
    };
    const idempotencyKey = deliveryKey(uid, job);
    const envelope = senderFingerprint(uid, idempotencyKey);
    const receiptGeneration = job.trackReceipt && generationBinding(uid, idempotencyKey, destination.receiptGeneration);
    return { ...job, idempotencyKey, ...(envelope ? { senderFingerprint: envelope } : {}),
      ...(receiptGeneration ? { receiptGeneration } : {}) };
  }

  async function send(uid, job, attemptedThrough, profile, at) {
    const current = currentDestination(uid);
    const dispatchAt = now();
    if (!matchingJobDestination(uid, current, job)) {
      if (job.attempts) invalidate(uid, { destination: current });
      return false;
    }
    if (dispatchAt >= job.startedAt + IDEMPOTENCY_WINDOW) {
      if (job.attempts) finishWithoutResponse(uid, accounts().get(uid), current);
      return false;
    }
    if (!reminderAllowedAt(profile, dispatchAt, job.timeZone)) return false;

    const eligible = allowedProgressDeliveryPeriods(job.periods, uid, allowMonth);
    if (eligible.length !== job.periods.length) {
      // A previously submitted monthly or combined message must never change its content
      // or release its claimed periods. A new combined message can still send just the week.
      if (job.attempts) { finishWithoutResponse(uid, accounts().get(uid), current); return false; }
      if (!eligible.length) return false;
      job = newJob(uid, current, profile, eligible, at);
    }

    // Persist the attempt first. A restart after an ambiguous response must keep the exact
    // same idempotency key and content, and must consume the attempt that may already be sent.
    const marked = { ...attemptedThrough };
    for (const { period, through } of job.periods) marked[period] = through;
    const claimed = {
      ...job,
      attempts: job.attempts + 1,
      nextAt: at + (RETRY_DELAYS[job.attempts] ?? IDEMPOTENCY_WINDOW),
    };
    const record = { ...accounts().get(uid), attemptedThrough: marked, pending: claimed };
    commit(uid, record);

    const controller = new AbortController();
    inFlight = { uid, controller };
    const jobKey = claimed.idempotencyKey;
    trackDelivery(uid, jobKey, 'attempted', {
      periods: claimed.periods.map(({ period, start, through }) => ({ period, start, through })),
    });
    let response;
    try {
      const { subject, text, idempotencyKey, trackReceipt } = claimed;
      response = await deliver(
        { to: current.email, subject, text, idempotencyKey, ...(trackReceipt ? { trackReceipt } : {}) },
        { signal: controller.signal },
      );
    } catch {
      if (!controller.signal.aborted) onError('send');
      response = { outcome: 'transient' };
    } finally {
      inFlight = null;
    }
    // A webhook, opt-out or account removal may already have closed this attempt.
    // An update to a different receipt leaves the active claim in place.
    const row = accounts().get(uid);
    if (controller.signal.aborted || row?.pending !== claimed) return true;
    try {
      if (claimed.trackReceipt && response?.outcome === 'sent') {
        if (validMessageId(response.messageId)) {
          const hash = messageHash(uid, jobKey, response.messageId);
          finishWithReceipt(uid, row, { jobKey, messageHash: hash, status: 'accepted', occurredAt: null });
          trackDelivery(uid, jobKey, 'accepted', { messageId: response.messageId });
          return true;
        }
        response = { outcome: 'invalid-response' };
      }
      const delay = retryDelay(response, claimed.attempts);
      const nextAt = delay === null ? Infinity : now() + delay;
      const destination = currentDestination(uid);
      if (!matchingJobDestination(uid, destination, claimed)) invalidate(uid, { destination });
      else if (nextAt < claimed.startedAt + IDEMPOTENCY_WINDOW && jobAllowed(uid, claimed)) {
        commit(uid, { ...row, pending: { ...claimed, nextAt } });
      } else {
        if (claimed.attempts > 1 || RETRYABLE.has(response?.outcome)) finishWithoutResponse(uid, row, destination);
        else commit(uid, { ...row, pending: null });
        if (response?.outcome === 'sent') {
          trackDelivery(uid, jobKey, 'accepted', { messageId: response.messageId });
        } else if (claimed.attempts === 1 && response?.outcome === 'permanent' && response.code === 'provider-refused') {
          // After an ambiguous attempt, a later refusal cannot confirm what the provider did before.
          trackDelivery(uid, jobKey, 'rejected');
        }
      }
    } catch { onError('store'); }
    return true;
  }

  async function prepare(uid, at) {
    const record = accounts().get(uid);
    let queued = record?.pending;
    const destination = currentDestination(uid);
    if (!destination || (queued && (!matchingJobDestination(uid, destination, queued) || !canonicalJob(uid, queued)))) {
      if (queued) invalidate(uid, { destination });
      return false;
    }
    if (queued && (!withinRetryWindow(queued, at) ||
        (queued.senderFingerprint && queued.senderFingerprint !== senderFingerprint(uid, queued.idempotencyKey)))) {
      // Reusing a key with another sender would change the provider's request. The
      // first attempt can still be reconciled with its original receipt and consent.
      finishWithoutResponse(uid, record, destination);
      return false;
    }
    if (queued && !jobAllowed(uid, queued)) {
      finishWithoutResponse(uid, record, destination);
      queued = null;
    }
    // Leave the earlier attempt marks in place even when an address was changed or a queued
    // message cannot be sent. Re-enabling a channel never replays a possibly accepted period.
    const attemptedThrough = record?.attemptedThrough ?? noAttempts();
    const preference = queued ? destination : { ...destination, attemptedThrough };
    const summary = (readSummary || readState)(uid);
    const due = dueProgressPeriods(preference, summary, at);
    const periods = queued ? due : allowedProgressDeliveryPeriods(due, uid, allowMonth);
    if (queued && !queued.periods.every(row => periods.some(period => period.period === row.period &&
        period.start === row.start && period.through === row.through))) {
      finishWithoutResponse(uid, record, destination);
      return false;
    }
    if (!periods.length || (queued && queued.nextAt > at)) return false;
    const profile = readSummary ? readState(uid) : summary;
    if (!profile || !reminderAllowedAt(profile, at, destination.timeZone)) return false;

    if (queued) {
      if (!queued.periods.every(period => hasProgressWorkout(profile, period))) { finishWithoutResponse(uid, record, destination); return false; }
      return send(uid, queued, attemptedThrough, profile, at);
    }
    const activePeriods = periods.filter(period => hasProgressWorkout(profile, period));
    if (!activePeriods.length) return false;
    return send(uid, newJob(uid, destination, profile, activePeriods, at), attemptedThrough, profile, at);
  }

  async function tick() {
    if (!enabled() || dispatching) return;
    dispatching = true;
    try {
      accounts(); // Fail before walking every account if the queue cannot be read.
      let attempts = 0;
      for (const uid of userIds()) {
        if (attempts >= MAX_PER_TICK || !enabled()) break;
        try { if (await prepare(uid, now())) attempts++; }
        catch { onError('store'); }
      }
    } catch { onError('store'); }
    finally { dispatching = false; }
  }

  return { tick, onStatus, invalidate, recheckDestination, removeUser };
}
