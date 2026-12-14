import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { atomicWrite } from '../../durable.js';
import { validProgressDay } from '../core/progress-periods.js';

const DAY = 86_400_000;
const WINDOW = 30 * DAY;
const CHANNELS = ['push', 'email', 'whatsapp'];
const BILLED_CHANNELS = ['email', 'whatsapp'];
const STATES = new Set(['attempted', 'rejected', 'accepted', 'delivered', 'failed']);
const MESSAGE_STATES = new Set(['accepted', 'delivered', 'failed']);
const MIN_ACCOUNTS = 3;
const digest = /^[A-Za-z0-9_-]{43}$/;
const object = value => value != null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const dayOf = at => Math.floor(at / DAY) * DAY;
const validDay = value => integer(value) && value % DAY === 0;
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const empty = () => Object.fromEntries(CHANNELS.map(channel => [channel, {}]));
const hidden = () => ({ optOutAccounts: null, attempted: null, accepted: null, delivered: null,
  duplicateAccepts: null, costPerDelivery: null });

function load(file) {
  let body;
  try { body = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
  if (body?.version !== 1 || !object(body.channels)) throw new Error('Invalid delivery metrics');
  for (const channel of CHANNELS) {
    const accounts = body.channels[channel];
    if (!object(accounts)) throw new Error('Invalid delivery channel');
    for (const [key, row] of Object.entries(accounts)) {
      if (!digest.test(key) || !object(row) || !Array.isArray(row.optOutDays) || row.optOutDays.length > 2 ||
          !row.optOutDays.every(validDay) || !object(row.attempts)) {
        throw new Error('Invalid delivery account');
      }
      for (const [id, attempt] of Object.entries(row.attempts)) {
        if (!digest.test(id) || !object(attempt) || !validDay(attempt.day) || !digest.test(attempt.occurrence) ||
            !['attempted', 'accepted', 'rejected'].includes(attempt.status) || !object(attempt.messages) ||
            !Object.entries(attempt.messages).every(([hash, receipt]) => digest.test(hash) && object(receipt) &&
              MESSAGE_STATES.has(receipt.status) && validDay(receipt.day) && receipt.day >= attempt.day)) {
          throw new Error('Invalid delivery attempt');
        }
      }
    }
  }
  return body.channels;
}

/** An explicitly verified, uniform per-message tariff. A channel without a tariff stays unavailable. */
export function progressDeliveryRates(raw) {
  if (!raw) return () => null;
  const rows = JSON.parse(raw);
  const fields = ['channel', 'basis', 'currency', 'validFrom', 'microsPerMessage'];
  if (!Array.isArray(rows) || rows.some(row => !object(row) || Object.keys(row).length !== fields.length ||
      !fields.every(field => Object.hasOwn(row, field)) || !BILLED_CHANNELS.includes(row.channel) ||
      !['accepted', 'delivered'].includes(row.basis) || !['BRL', 'USD'].includes(row.currency) ||
      !validDay(row.validFrom) || !integer(row.microsPerMessage) ||
      rows.some(other => other !== row && other?.channel === row.channel && other.validFrom === row.validFrom))) {
    throw new TypeError('Invalid Buddy delivery rates');
  }
  rows.sort((a, b) => b.validFrom - a.validFrom);
  return (channel, day) => rows.find(row => row.channel === channel && row.validFrom <= day) ?? null;
}

function accountEvidence(row, from, through) {
  const attempts = Object.values(row.attempts).filter(({ day }) => day >= from && day < through);
  const messages = new Map();
  const occurrences = new Map();
  let acceptedWithoutId = 0, unaccepted = 0;
  let unresolved = false;
  for (const { occurrence, day, status, messages: associated } of attempts) {
    const ids = Object.entries(associated);
    if (!ids.length && status === 'accepted') acceptedWithoutId++;
    if (!ids.length && status !== 'accepted') unaccepted++;
    if (!ids.length && status !== 'rejected') unresolved = true;
    for (const [id, result] of ids) {
      const previous = messages.get(id);
      if (previous) {
        if (result.status !== 'accepted' && (previous.status === 'accepted' || result.day >= previous.receiptDay)) {
          messages.set(id, { ...previous, receiptDay: result.day, status: result.status });
        }
        continue;
      }
      messages.set(id, { day, receiptDay: result.day, status: result.status });
      if (!occurrences.has(occurrence)) occurrences.set(occurrence, new Set());
      occurrences.get(occurrence).add(id);
    }
  }
  const known = [...messages.values()];
  const terminal = known.filter(({ status }) => status !== 'accepted').length;
  return {
    optOut: row.optOutDays.some(day => day >= from && day < through),
    attempted: attempts.length, accepted: known.length + acceptedWithoutId, unaccepted,
    delivered: known.filter(({ status }) => status === 'delivered').length,
    duplicateAccepts: [...occurrences.values()].reduce((sum, ids) => sum + ids.size - 1, 0),
    known, terminal, unresolved: unresolved || terminal !== known.length,
  };
}

function count(rows, field) {
  const positive = rows.filter(row => row[field] > 0);
  if (rows.length < MIN_ACCOUNTS || (positive.length > 0 && positive.length < MIN_ACCOUNTS) ||
      (rows.length > positive.length && rows.length - positive.length < MIN_ACCOUNTS)) return null;
  return positive.reduce((sum, row) => sum + row[field], 0);
}

function price(rows, channel, rateFor, delivered) {
  if (!delivered || rows.some(row => row.unresolved)) return null;
  let total = 0n, currency;
  for (const { known } of rows) {
    for (const message of known) {
      const rate = rateFor(channel, message.day);
      const receiptRate = rateFor(channel, message.receiptDay);
      if (!rate || !receiptRate || (currency && currency !== rate.currency) || receiptRate.validFrom !== rate.validFrom) return null;
      currency = rate.currency;
      if (rate.basis === 'accepted' || message.status === 'delivered') total += BigInt(rate.microsPerMessage);
    }
  }
  const divisor = BigInt(delivered);
  const average = (total + divisor / 2n) / divisor;
  return currency && average <= BigInt(Number.MAX_SAFE_INTEGER) ? { currency, averageMicros: Number(average) } : null;
}

function channelReport(accounts, channel, from, through, rateFor) {
  const evidence = Object.values(accounts).map(row => accountEvidence(row, from, through));
  const activity = evidence.filter(row => row.attempted);
  const optOuts = evidence.filter(row => row.optOut).length;
  const withoutProviderAcceptance = activity.filter(row => row.unaccepted).length;
  const accepted = withoutProviderAcceptance > 0 && withoutProviderAcceptance < MIN_ACCOUNTS ? null : count(activity, 'accepted');
  const withoutConfirmedDelivery = activity.filter(row => row.accepted > row.delivered).length;
  const delivered = channel === 'push' || (withoutConfirmedDelivery > 0 && withoutConfirmedDelivery < MIN_ACCOUNTS)
    ? null : count(activity.filter(row => row.terminal), 'delivered');
  const duplicateAccepts = channel === 'push' ? null : count(activity.filter(row => row.known.length), 'duplicateAccepts');
  return {
    optOutAccounts: optOuts >= MIN_ACCOUNTS ? optOuts : null,
    attempted: count(activity, 'attempted'),
    accepted,
    delivered,
    duplicateAccepts,
    costPerDelivery: accepted !== null && duplicateAccepts !== null ? price(activity, channel, rateFor, delivered) : null,
  };
}

export function createProgressDeliveryMetrics({ dataDir, secret, now = Date.now, rateFor = () => null, accounts,
  idle = setInterval, onError = () => {} }) {
  const file = path.join(dataDir, 'buddy-progress-delivery-metrics.json');
  let channels, dirty = false, fault = false, prunedThrough;
  const key = (...parts) => createHmac('sha256', secret)
    .update(JSON.stringify(['buddy-progress-delivery-metrics', ...parts])).digest('base64url');
  const activeKeys = (channel, ids) => new Set(ids.map(uid => key('account', channel, uid)));

  function state() { return channels ??= load(file); }

  function failed() {
    if (!fault) onError();
    fault = true;
  }

  function save() {
    if (!dirty) return true;
    try {
      atomicWrite(file, JSON.stringify({ version: 1, channels: state() }), 0o600);
      dirty = false;
      fault = false;
      return true;
    } catch { failed(); return false; }
  }

  function prune(day) {
    if (day === prunedThrough) return;
    const from = day - WINDOW;
    const liveIds = accounts?.();
    for (const channel of CHANNELS) {
      const rows = state()[channel];
      const live = liveIds && Object.keys(rows).length ? activeKeys(channel, liveIds) : null;
      for (const [id, row] of Object.entries(rows)) {
        if (live && !live.has(id)) { delete rows[id]; dirty = true; continue; }
        const days = row.optOutDays.filter(value => value >= from);
        if (days.length !== row.optOutDays.length) { row.optOutDays = days; dirty = true; }
        for (const [attemptId, attempt] of Object.entries(row.attempts)) {
          if (attempt.day < from) { delete row.attempts[attemptId]; dirty = true; }
        }
        if (!row.optOutDays.length && !Object.keys(row.attempts).length) { delete rows[id]; dirty = true; }
      }
    }
    prunedThrough = day;
  }

  function mutate(update) {
    try {
      const day = dayOf(now());
      prune(day);
      if (update(day)) dirty = true;
      return save();
    } catch { failed(); return false; }
  }

  function record(channel, uid, event) {
    if (!CHANNELS.includes(channel) || !token(uid) || !token(event?.attemptKey) || !STATES.has(event.status)) return;
    mutate(day => {
      const accounts = state()[channel], id = key('account', channel, uid);
      const attemptId = key('attempt', id, event.attemptKey);
      const prior = accounts[id]?.attempts[attemptId];
      if (!prior) {
        const period = Array.isArray(event.periods) && event.periods[0];
        if (event.status !== 'attempted' || !['week', 'month'].includes(period?.period) ||
            !validProgressDay(period.start) || !validProgressDay(period.through) || period.through <= period.start) return false;
        const row = accounts[id] ??= { optOutDays: [], attempts: {} };
        row.attempts[attemptId] = { day, occurrence: key('occurrence', id, period.period, period.start),
          status: 'attempted', messages: {} };
        return true;
      }
      if (event.status === 'attempted') return false;
      if (channel !== 'push' && MESSAGE_STATES.has(event.status) && token(event.messageKey)) {
        const message = key('message', id, event.messageKey);
        const current = prior.messages[message];
        if (current?.status === event.status || (current && event.status === 'accepted')) return false;
        prior.messages[message] = { status: event.status, day: Math.max(prior.day, day) };
        return true;
      }
      if (event.status === 'accepted' && prior.status !== 'accepted') { prior.status = 'accepted'; return true; }
      if (event.status === 'rejected' && prior.status === 'attempted' && !Object.keys(prior.messages).length) {
        prior.status = 'rejected';
        return true;
      }
      return false;
    });
  }

  function optOut(channel, uid) {
    if (!CHANNELS.includes(channel) || !token(uid)) return;
    mutate(day => {
      const accounts = state()[channel];
      const row = accounts[key('account', channel, uid)] ??= { optOutDays: [], attempts: {} };
      if (row.optOutDays.includes(day)) return false;
      row.optOutDays = [day, ...row.optOutDays].sort((a, b) => b - a).slice(0, 2);
      return true;
    });
  }

  function removeUser(uid) {
    const forget = stored => {
      let changed = false;
      for (const channel of CHANNELS) {
        const rows = stored[channel], id = key('account', channel, uid);
        if (object(rows) && Object.hasOwn(rows, id)) { delete rows[id]; changed = true; }
      }
      return changed;
    };
    try { state(); }
    catch {
      failed();
      // A malformed unrelated row can block the report. A readable envelope still lets
      // account deletion scrub the relevant pseudonyms without rebuilding the ledger.
      try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (stored?.version !== 1 || !object(stored.channels)) return false;
        if (forget(stored.channels)) atomicWrite(file, JSON.stringify(stored), 0o600);
        return true;
      } catch (error) { return error.code === 'ENOENT'; }
    }
    return mutate(() => forget(state()));
  }

  function report(at = now()) {
    const through = dayOf(at), from = through - WINDOW;
    try {
      const rows = state();
      if (!fault) {
        const liveIds = accounts?.();
        const reports = CHANNELS.map(channel => {
          const stored = rows[channel];
          const live = liveIds && Object.keys(stored).length ? activeKeys(channel, liveIds) : null;
          const current = live ? Object.fromEntries(Object.entries(stored).filter(([id]) => live.has(id))) : stored;
          return [channel, channelReport(current, channel, from, through, rateFor)];
        });
        return { partial: false, value: { from, through, channels: Object.fromEntries(reports) } };
      }
    } catch { failed(); }
    return { partial: true, value: { from, through,
      channels: Object.fromEntries(CHANNELS.map(channel => [channel, hidden()])) } };
  }

  idle(() => mutate(() => false), 3_600_000)?.unref?.();
  return { record, optOut, removeUser, report };
}
