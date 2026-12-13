import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createProgressDeliveryMetrics, progressDeliveryRates } from '../coach/buddy/progress-delivery-metrics.js';

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T00:00:00Z');
const WEEK = { period: 'week', start: '2026-05-25', through: '2026-05-31' };
const MONTH = { period: 'month', start: '2026-05-01', through: '2026-05-31' };
const IDS = Array.from({ length: 6 }, (_, index) => `00000000-1111-4444-8000-00000000000${index + 1}`);
const HIDDEN = {
  optOutAccounts: null, attempted: null, accepted: null, delivered: null,
  duplicateAccepts: null, costPerDelivery: null,
};

function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-delivery-metrics-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let at = START;
  let accounts = IDS;
  let maintain;
  const errors = [];
  const create = overrides => createProgressDeliveryMetrics({
    dataDir, secret: 'delivery metrics test fixture', now: () => at,
    accounts: () => accounts, onError: () => errors.push('unavailable'),
    idle: fn => { maintain = fn; }, ...options, ...overrides,
  });
  return {
    metrics: create(), restart: create, errors, file: path.join(dataDir, 'buddy-progress-delivery-metrics.json'),
    at: instant => { at = instant; }, accounts: ids => { accounts = ids; }, maintain: () => maintain(),
  };
}

const results = (metrics, channel) => metrics.report().value.channels[channel];
const claim = (metrics, channel, uid, attemptKey, periods = [WEEK]) =>
  metrics.record(channel, uid, { attemptKey, status: 'attempted', periods });
const status = (metrics, channel, uid, attemptKey, state, messageKey) =>
  metrics.record(channel, uid, { attemptKey, status: state, ...(messageKey && { messageKey }) });
const emailRate = (validFrom = START) => progressDeliveryRates(JSON.stringify([
  { channel: 'email', basis: 'accepted', currency: 'USD', validFrom, microsPerMessage: 1234 },
]));

test('deduplicates combined Push attempts and opt-outs, counts provider acceptance, and waits for the UTC day to close', t => {
  const f = fixture(t);
  for (const uid of IDS.slice(0, 3)) {
    for (let index = 0; index < 3; index++) {
      claim(f.metrics, 'push', uid, 'both-attempt', [WEEK, MONTH]);
      status(f.metrics, 'push', uid, 'both-attempt', 'accepted');
      f.metrics.optOut('push', uid);
    }
    status(f.metrics, 'push', uid, 'both-attempt', 'delivered', 'unsupported-device-receipt');
  }
  const current = f.metrics.report();
  assert.equal(current.partial, false);
  assert.equal(current.value.from, START - 30 * DAY);
  assert.equal(current.value.through, START);
  assert.deepEqual(current.value.channels.push, HIDDEN);

  f.at(START + DAY + 123);
  for (const uid of IDS.slice(0, 3)) {
    f.metrics.optOut('push', uid);
    f.metrics.optOut('push', uid);
  }
  assert.deepEqual(results(f.restart(), 'push'), { ...HIDDEN, optOutAccounts: 3, attempted: 3, accepted: 3 });
  const disk = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(Object.values(disk.channels.push).map(row => row.optOutDays), Array(3).fill([START + DAY, START]));
  assert.deepEqual(Object.values(disk.channels.push).map(row => Object.keys(row.attempts).length), [1, 1, 1]);
});

test('suppresses a single non-accepted send among accounts with other accepted pushes', t => {
  const f = fixture(t);
  for (const uid of IDS.slice(0, 3)) {
    claim(f.metrics, 'push', uid, 'job');
    status(f.metrics, 'push', uid, 'job', 'accepted');
  }
  claim(f.metrics, 'push', IDS[0], 'no-receipt');
  f.at(START + DAY);
  assert.deepEqual(results(f.metrics, 'push'), { ...HIDDEN, attempted: 4 });
});

test('account removal scrubs its pseudonym even when another row invalidates the report', t => {
  const f = fixture(t);
  claim(f.metrics, 'push', IDS[0], 'job');
  const disk = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const [key] = Object.keys(disk.channels.push);
  disk.channels.email.damaged = { uncertain: true };
  fs.writeFileSync(f.file, JSON.stringify(disk));
  const restarted = f.restart();
  restarted.removeUser(IDS[0]);
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(Object.hasOwn(after.channels.push, key), false);
  assert.deepEqual(after.channels.email.damaged, { uncertain: true });
  assert.equal(restarted.report().partial, true);
});

test('prices Email by distinct accepted IDs and completed delivery, with repeat IDs and extra sends', t => {
  const f = fixture(t, { rateFor: emailRate() });
  for (const [index, uid] of IDS.entries()) {
    const primary = `primary-${index}`;
    claim(f.metrics, 'email', uid, 'first');
    status(f.metrics, 'email', uid, 'first', 'accepted', primary);
    if (index < 3) {
      const extra = `extra-${index}`;
      claim(f.metrics, 'email', uid, 'second');
      status(f.metrics, 'email', uid, 'second', 'accepted', primary);
      status(f.metrics, 'email', uid, 'second', 'delivered', primary);
      status(f.metrics, 'email', uid, 'second', 'accepted', extra);
      status(f.metrics, 'email', uid, 'second', 'failed', extra);
    } else status(f.metrics, 'email', uid, 'first', 'delivered', primary);
  }
  f.at(START + DAY);
  const email = { ...HIDDEN, attempted: 9, accepted: 9, delivered: 6, duplicateAccepts: 3,
    costPerDelivery: { currency: 'USD', averageMicros: 1851 } };
  assert.deepEqual(results(f.metrics, 'email'), email);
  assert.deepEqual(results(f.restart(), 'email'), email);
  assert.deepEqual(results(f.restart({ rateFor: progressDeliveryRates() }), 'email'), { ...email, costPerDelivery: null });
  assert.deepEqual(results(f.restart({ rateFor: emailRate(START + DAY) }), 'email'), { ...email, costPerDelivery: null });

  claim(f.metrics, 'email', IDS[0], 'pending-provider');
  f.at(START + 2 * DAY);
  assert.deepEqual(results(f.metrics, 'email'), { ...email, attempted: 10, accepted: null, costPerDelivery: null });
});

test('uses WhatsApp receipts and definite refusals and hides totals with rare outcomes or missing tariff', t => {
  const f = fixture(t);
  for (const [index, uid] of IDS.entries()) {
    claim(f.metrics, 'whatsapp', uid, 'weekly');
    if (index >= 3) {
      status(f.metrics, 'whatsapp', uid, 'weekly', 'rejected');
      continue;
    }
    const id = `identified-${index}`;
    status(f.metrics, 'whatsapp', uid, 'weekly', 'accepted', id);
    status(f.metrics, 'whatsapp', uid, 'weekly', 'delivered', id);
    status(f.metrics, 'whatsapp', uid, 'weekly', 'accepted', id);
    status(f.metrics, 'whatsapp', uid, 'weekly', 'delivered', id);
  }
  f.at(START + DAY);
  assert.deepEqual(results(f.metrics, 'whatsapp'), { ...HIDDEN, attempted: 6, accepted: 3, delivered: 3, duplicateAccepts: 0 });

  claim(f.metrics, 'whatsapp', IDS[0], 'second-send');
  status(f.metrics, 'whatsapp', IDS[0], 'second-send', 'accepted', 'failed-id');
  status(f.metrics, 'whatsapp', IDS[0], 'second-send', 'failed', 'failed-id');
  f.metrics.optOut('whatsapp', IDS[0]);
  f.at(START + 2 * DAY);
  const whatsapp = results(f.metrics, 'whatsapp');
  assert.equal(whatsapp.attempted, 7);
  assert.equal(whatsapp.delivered, null);
  assert.equal(whatsapp.duplicateAccepts, null);
  assert.equal(whatsapp.optOutAccounts, null);
  assert.equal(whatsapp.costPerDelivery, null);
});

test('retains exactly the closed 30-day window across restart and removes accounts durably', t => {
  const f = fixture(t);
  status(f.metrics, 'whatsapp', IDS[0], 'legacy-no-claim', 'delivered', 'legacy-message-id');
  status(f.metrics, 'email', IDS[0], 'legacy-no-claim', 'accepted', 'legacy-email-id');
  assert.equal(fs.existsSync(f.file), false);
  for (const uid of IDS.slice(0, 4)) {
    claim(f.metrics, 'push', uid, 'recorded-at-floor');
    status(f.metrics, 'push', uid, 'recorded-at-floor', 'accepted');
    f.metrics.optOut('email', uid);
  }
  f.at(START + 30 * DAY);
  const restored = f.restart();
  assert.deepEqual(results(restored, 'push'), { ...HIDDEN, attempted: 4, accepted: 4 });
  assert.deepEqual(results(restored, 'email'), { ...HIDDEN, optOutAccounts: 4 });

  restored.removeUser(IDS[0]);
  f.accounts(IDS.slice(1));
  assert.deepEqual(results(f.restart(), 'push'), { ...HIDDEN, attempted: 3, accepted: 3 });
  assert.deepEqual(results(f.restart(), 'email'), { ...HIDDEN, optOutAccounts: 3 });
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.file, 'utf8')).channels.push).length, 3);

  f.at(START + 31 * DAY);
  assert.deepEqual(results(f.restart(), 'push'), HIDDEN);
  assert.deepEqual(results(f.restart(), 'email'), HIDDEN);
  f.maintain();
  const pruned = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(pruned.channels, { push: {}, email: {}, whatsapp: {} });
});

test('persists only pseudonyms and refuses malformed storage without replacing the ledger', t => {
  const f = fixture(t);
  const address = 'delivery-fixture@example.invalid';
  const providerId = 'uuid-provider:00000000-2222-4444-8000-000000000009';
  for (const uid of IDS.slice(0, 3)) {
    claim(f.metrics, 'email', uid, address);
    status(f.metrics, 'email', uid, address, 'delivered', providerId);
    f.metrics.optOut('email', uid);
  }
  const bytes = fs.readFileSync(f.file, 'utf8');
  for (const raw of [address, providerId, WEEK.start, WEEK.through, ...IDS]) assert.equal(bytes.includes(raw), false);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const disk = JSON.parse(bytes);
  for (const [key, row] of Object.entries(disk.channels.email)) {
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    for (const [id, attempt] of Object.entries(row.attempts)) {
      assert.match(id, /^[A-Za-z0-9_-]{43}$/);
      assert.match(attempt.occurrence, /^[A-Za-z0-9_-]{43}$/);
      assert.ok(Object.keys(attempt.messages).every(message => /^[A-Za-z0-9_-]{43}$/.test(message)));
    }
  }

  const key = Object.keys(disk.channels.email)[0];
  disk.channels.email.invalid = disk.channels.email[key];
  const corrupted = JSON.stringify(disk);
  fs.writeFileSync(f.file, corrupted);
  const restarted = f.restart();
  f.at(START + DAY);
  const report = restarted.report();
  assert.equal(report.partial, true);
  assert.deepEqual(report.value.channels, { push: HIDDEN, email: HIDDEN, whatsapp: HIDDEN });
  claim(restarted, 'email', IDS[0], 'new-attempt');
  assert.equal(fs.readFileSync(f.file, 'utf8'), corrupted);
  assert.deepEqual(f.errors, ['unavailable']);
});
