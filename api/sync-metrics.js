import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { atomicWrite } from './durable.js';

const HOUR_MS = 3_600_000;
const WINDOW_MS = 30 * 24 * HOUR_MS;
const RECEIPT_MS = 120_000;
const FLUSH_MS = 15_000;
const MAX_RECEIPTS = 4096;
const MIN_ACCOUNTS = 3;
const BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000, 120000];
const DIRECTIONS = ['upload', 'download'];
const OUTCOMES = ['completed', 'conflicts', 'rejected', 'unavailable', 'interrupted'];
const SIGNALS = ['server', 'device', ...OUTCOMES.slice(1)];
const hour = at => Math.floor(at / HOUR_MS) * HOUR_MS;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const empty = timing => ({ samples: 0, accounts: [], ...(timing ? { bins: Array(BOUNDS.length + 1).fill(0) } : {}) });
const timed = signal => signal === 'server' || signal === 'device';
const accountKey = /^[A-Za-z0-9_-]{43}$/;

function validRow(row, timing) {
  if (!isCount(row?.samples) || !(row.accounts === true ||
      (Array.isArray(row.accounts) && row.accounts.length < MIN_ACCOUNTS &&
        row.accounts.every(key => typeof key === 'string' && accountKey.test(key))))) return false;
  return !timing || (Array.isArray(row.bins) && row.bins.length === BOUNDS.length + 1 &&
    row.bins.every(isCount) && row.bins.reduce((sum, value) => sum + value, 0) === row.samples);
}

function addAccounts(row, accounts) {
  if (row.accounts === true || accounts === true) {
    row.accounts = true;
    return;
  }
  const combined = [...new Set([...row.accounts, ...accounts])];
  row.accounts = combined.length >= MIN_ACCOUNTS ? true : combined;
}

function nearestUpper(row, percent) {
  const rank = Math.ceil(row.samples * percent);
  let cumulative = 0;
  const index = row.bins.findIndex(count => (cumulative += count) >= rank);
  return BOUNDS[index] ?? null;
}

const timingReport = row => row.accounts === true && isCount(row.samples) && row.samples >= MIN_ACCOUNTS
  ? { samples: row.samples, p50UpperMs: nearestUpper(row, 0.5), p95UpperMs: nearestUpper(row, 0.95) } : null;

function directionReport(rows) {
  const outcomes = Object.fromEntries(OUTCOMES.map(outcome => [outcome, rows[outcome === 'completed' ? 'server' : outcome]]));
  // Publish all outcome cells together so a known total cannot reveal a suppressed count.
  const show = Object.values(outcomes).some(row => row.samples > 0) && Object.values(outcomes)
    .every(row => isCount(row.samples) && (row.samples === 0 || row.accounts === true));
  return { server: timingReport(rows.server), device: timingReport(rows.device),
    outcomes: show ? Object.fromEntries(Object.entries(outcomes).map(([key, row]) => [key, row.samples])) : null };
}

export function createSyncMetrics({ file, secret, now = Date.now, onError = () => {} }) {
  let storageFailed = false;
  let canSave = true;
  let buckets = {};
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data?.v !== 1 || !isObject(data.buckets)) throw new Error('Unsupported sync metrics');
    buckets = data.buckets;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      storageFailed = true;
      canSave = false;
      onError();
    }
  }

  let timer = null;
  let prunedFrom;
  const receipts = new Map();

  function prune(at) {
    const from = hour(at - RECEIPT_MS) - WINDOW_MS;
    if (from === prunedFrom) return;
    prunedFrom = from;
    for (const key of Object.keys(buckets)) {
      const start = Number(key);
      if (!Number.isSafeInteger(start) || start % HOUR_MS || start < from || start > hour(at)) delete buckets[key];
    }
  }

  function queueFlush() {
    if (timer !== null || !canSave) return;
    timer = setTimeout(() => {
      timer = null;
      prune(now());
      try {
        atomicWrite(file, JSON.stringify({ v: 1, buckets }), 0o600);
        storageFailed = false;
      } catch {
        if (!storageFailed) onError();
        storageFailed = true;
        queueFlush();
      }
    }, FLUSH_MS);
    timer.unref();
  }

  function record(direction, signal, uid, at, ms) {
    prune(now());
    const start = hour(at);
    if (start < prunedFrom) return;
    const bucket = isObject(buckets[start]) ? buckets[start] : (buckets[start] = {});
    const key = `${direction}:${signal}`;
    const timing = timed(signal);
    const row = validRow(bucket[key], timing) ? bucket[key] : (bucket[key] = empty(timing));
    if (row.samples >= Number.MAX_SAFE_INTEGER) return;
    if (timing && (!Number.isFinite(ms) || ms < 0)) return;
    row.samples++;
    if (row.accounts !== true) {
      const account = createHmac('sha256', secret).update('budboost-sync-metrics:v1\0').update(uid).digest('base64url');
      addAccounts(row, [account]);
    }
    if (timing) {
      const index = BOUNDS.findIndex(bound => ms <= bound);
      row.bins[index < 0 ? BOUNDS.length : index]++;
    }
    queueFlush();
  }

  function observe(direction, uid, outcome, ms) {
    if (!DIRECTIONS.includes(direction) || !OUTCOMES.includes(outcome)) return;
    record(direction, outcome === 'completed' ? 'server' : outcome, uid, now(), ms);
  }

  function issue(direction, uid) {
    const at = now();
    for (const [id, previous] of receipts) {
      if (at - previous.at < RECEIPT_MS) break;
      receipts.delete(id);
    }
    if (receipts.size >= MAX_RECEIPTS) return null;
    const receipt = randomBytes(18).toString('base64url');
    receipts.set(receipt, { uid, at, direction });
    return receipt;
  }

  function receive(uid, receipt, ms) {
    if (!isCount(ms) || ms > 60_000) return false;
    const issued = receipts.get(receipt);
    const elapsed = issued ? now() - issued.at : Infinity;
    if (!issued || issued.uid !== uid || elapsed < 0 || elapsed >= RECEIPT_MS) return false;
    receipts.delete(receipt);
    record(issued.direction, 'device', uid, issued.at, ms);
    return true;
  }

  function report(at = now()) {
    const through = hour(at - RECEIPT_MS);
    const from = through - WINDOW_MS;
    const totals = Object.fromEntries(DIRECTIONS.map(direction => [direction, Object.fromEntries(
      SIGNALS.map(signal => [signal, empty(timed(signal))]))]));
    for (const [key, bucket] of Object.entries(buckets)) {
      const start = Number(key);
      if (!Number.isSafeInteger(start) || start % HOUR_MS || start < from || start >= through) continue;
      for (const direction of DIRECTIONS) for (const signal of SIGNALS) {
        const row = bucket?.[`${direction}:${signal}`];
        const timing = timed(signal);
        if (!validRow(row, timing)) continue;
        const total = totals[direction][signal];
        total.samples += row.samples;
        addAccounts(total, row.accounts);
        if (timing) row.bins.forEach((count, index) => { total.bins[index] += count; });
      }
    }
    return { from, through, upload: directionReport(totals.upload), download: directionReport(totals.download) };
  }

  return { observe, issue, receive, report, storageFailed: () => storageFailed };
}
