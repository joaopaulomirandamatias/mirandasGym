import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressEmailDelivery } from '../coach/buddy/progress-email-delivery.js';

const MINUTE = 60_000;
const ORIGIN = 'https://budboost.example/treino';
const EMAIL = 'ana@account.example';
const OTHER = 'outra@account.example';
const OPEN = '2026-06-01T18:00:00Z';
const BEFORE = Date.parse('2026-05-30T12:00:00Z');
const sent = () => ({ outcome: 'sent', messageId: 'id' });
const transient = () => ({ outcome: 'transient', code: 'timeout' });
const noticeDestination = (overrides = {}) => ({
  email: EMAIL, cadence: 'both', timeZone: 'UTC', since: { week: BEFORE, month: BEFORE }, ...overrides,
});
const workout = d => ({ d, name: 'private training record', weight: 85, entries: [{ notes: 'private medical note' }] });

function fixture(t, { send = sent, summary } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-progress-email-queue-'));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  const file = path.join(dataDir, 'buddy-progress-email-deliveries.json');
  const digestKey = randomBytes(32);
  const users = new Set(['ana']);
  const destinations = new Map();
  const profiles = new Map([['ana', { workouts: [workout('2026-05-31')] }]]);
  const deliveries = [];
  const errors = [];
  let at = Date.parse(OPEN);
  let active = true;
  let reads = 0;
  let worker;
  const h = {
    file, users, destinations, profiles, deliveries, errors,
    snapshot: () => JSON.parse(fs.readFileSync(file, 'utf8')).accounts,
    raw: () => fs.readFileSync(file, 'utf8'),
    at: iso => { at = Date.parse(iso); },
    advance: ms => { at += ms; },
    flag: value => { active = value; },
    tick: () => worker.tick(),
    invalidate: uid => worker.invalidate(uid),
    remove: uid => worker.removeUser(uid),
    reads: () => reads,
    restart: (origin = ORIGIN) => { worker = createBuddyProgressEmailDelivery({ ...dependencies, origin }); },
  };
  const dependencies = {
    dataDir, digestKey, now: () => at, enabled: () => active,
    userIds: () => [...users],
    destinationFor: uid => users.has(uid) ? destinations.get(uid) : null,
    readState: uid => { reads++; return profiles.get(uid); },
    readSummary: summary ? uid => summary(profiles.get(uid)) : undefined,
    deliver: async message => {
      deliveries.push(message);
      return send(h, message);
    },
    onError: (...args) => errors.push(args),
  };
  h.restart();
  return h;
}

test('requires an enabled verified destination and a safe HTTPS application origin', async t => {
  const f = fixture(t);
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  assert.equal(fs.existsSync(f.file), false);
  f.destinations.set('ana', noticeDestination());
  f.flag(false);
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  for (const origin of ['http://budboost.example', 'https://user@budboost.example', 'https://budboost.example/treino?q=']) {
    assert.throws(() => f.restart(origin), /HTTPS/);
  }
});

test('coalesces closed periods and stores only a generic immutable message before delivery', async t => {
  const f = fixture(t, {
    send(h, message) {
      assert.equal(message.to, EMAIL);
      assert.match(message.idempotencyKey, /^[0-9a-f]{64}$/);
      assert.match(message.text, /https:\/\/budboost\.example\/treino\/#\/central\?period=week&start=2026-05-25/);
      assert.doesNotMatch(message.text, /private|account\.example|85|token/i);
      assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
      const [[uid, row]] = h.snapshot();
      assert.equal(uid, 'ana');
      assert.deepEqual(row.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
      assert.equal(row.pending.attempts, 1);
      assert.equal(row.pending.idempotencyKey, message.idempotencyKey);
      assert.equal(row.pending.text, message.text);
      assert.doesNotMatch(h.raw(), /ana@|private|account\.example/);
      return sent();
    },
  });
  f.destinations.set('ana', noticeDestination());
  await Promise.all([f.tick(), f.tick()]);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.snapshot()[0][1].pending, null);
  f.restart();
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(f.errors, []);
});

test('a timeout retries with identical text, destination and idempotency key after restart', async t => {
  const f = fixture(t, { send: h => h.deliveries.length === 1 ? transient() : sent() });
  f.destinations.set('ana', noticeDestination({ cadence: 'monthly' }));
  await f.tick();
  assert.match(f.deliveries[0].text, /period=month&start=2026-05-01/);
  assert.equal(f.snapshot()[0][1].pending.attempts, 1);
  f.restart();
  f.advance(MINUTE - 1);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  f.advance(1);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
  assert.deepEqual(f.deliveries[0], f.deliveries[1]);
  assert.equal(f.snapshot()[0][1].pending, null);
});

test('honors provider Retry-After but never retries for 24 hours or more', async t => {
  const f = fixture(t, {
    send: h => h.deliveries.length === 1
      ? { outcome: 'rate-limited', retryAfterMs: 10 * MINUTE }
      : { outcome: 'rate-limited', retryAfterMs: 24 * 60 * MINUTE },
  });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  f.advance(9 * MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.snapshot()[0][1].pending, null);
  f.advance(60 * MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
});

test('bounded backoff completes permanent failures and stops repeated transient failures', async t => {
  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination());
  for (const minutes of [0, 1, 5, 30, 30, 30]) {
    f.advance(minutes * MINUTE);
    await f.tick();
  }
  assert.equal(f.deliveries.length, 4);
  assert.equal(f.snapshot()[0][1].pending, null);

  const permanent = fixture(t, { send: () => ({ outcome: 'permanent', code: 'provider-refused' }) });
  permanent.destinations.set('ana', noticeDestination());
  await permanent.tick();
  assert.equal(permanent.snapshot()[0][1].pending, null);
  permanent.advance(30 * MINUTE);
  await permanent.tick();
  assert.equal(permanent.deliveries.length, 1);
});

test('drops ambiguous queued work after its first send leaves the provider idempotency window', async t => {
  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  f.restart();
  f.advance(24 * 60 * MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.snapshot()[0][1].pending, null);
});

test('changing the verified inbox or cadence cancels pending work without replaying its periods', async t => {
  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  f.destinations.set('ana', noticeDestination({ email: OTHER }));
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.snapshot()[0][1].pending, null);
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  f.restart();
  await f.tick();
  assert.equal(f.deliveries.length, 1);
});

test('unsubscribe and deletion win while a transport response is in flight', async t => {
  const f = fixture(t, { send: h => {
    h.destinations.delete('ana');
    h.invalidate('ana');
    return transient();
  } });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  assert.equal(f.snapshot()[0][1].pending, null);
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);

  const deleted = fixture(t, { send: h => {
    h.users.delete('ana');
    h.remove('ana');
    return transient();
  } });
  deleted.destinations.set('ana', noticeDestination());
  await deleted.tick();
  assert.deepEqual(deleted.snapshot(), []);
  deleted.restart();
  deleted.advance(MINUTE);
  await deleted.tick();
  assert.equal(deleted.deliveries.length, 1);
});

test('does not backfill closed periods after opt-in or count empty and current periods', async t => {
  const f = fixture(t);
  const onClosingDate = Date.parse('2026-06-01T17:00:00Z');
  f.destinations.set('ana', noticeDestination({ since: { week: onClosingDate, month: onClosingDate } }));
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  f.destinations.set('ana', noticeDestination());
  f.profiles.set('ana', { workouts: [workout('2026-06-01'), workout('2026-05-32')] });
  await f.tick();
  assert.deepEqual(f.deliveries, []);
  f.profiles.get('ana').workouts.push(workout('2026-05-30'));
  f.at('2026-06-03T00:00:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries, []);
});

test('honors São Paulo time, the profile week start, pause and quiet hours', async t => {
  const f = fixture(t, { send: h => h.deliveries.length === 1 ? transient() : sent() });
  const policy = {
    pauseUntil: Date.parse('2026-08-01T21:10:00Z'),
    quiet: { on: true, from: '18:00', to: '19:00', timeZone: 'America/Sao_Paulo' },
  };
  const before = Date.parse('2026-07-30T00:00:00Z');
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly', timeZone: 'America/Sao_Paulo', since: { week: before, month: null } }));
  f.profiles.set('ana', { weekStart: 6, workouts: [workout('2026-07-31')], reminderPolicy: policy });
  for (const time of ['2026-08-01T20:59:59Z', '2026-08-01T21:00:00Z', '2026-08-01T21:11:00Z']) {
    f.at(time);
    await f.tick();
    assert.deepEqual(f.deliveries, []);
  }
  f.at('2026-08-01T22:00:00Z');
  await f.tick();
  assert.match(f.deliveries[0].text, /start=2026-07-25/);
  policy.pauseUntil = Date.parse('2026-08-01T22:30:00Z');
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  f.at('2026-08-01T22:30:00Z');
  await f.tick();
  assert.deepEqual(f.deliveries[1], f.deliveries[0]);
});

test('pending changes in place never replace a previously saved message with a new URL or recipient', async t => {
  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  f.restart('https://novo.budboost.example');
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.snapshot()[0][1].pending, null);

  const modified = fixture(t, { send: transient });
  modified.destinations.set('ana', noticeDestination());
  await modified.tick();
  const persisted = JSON.parse(modified.raw());
  persisted.accounts[0][1].pending.text = 'https://wrong-origin.example';
  fs.writeFileSync(modified.file, JSON.stringify(persisted));
  modified.restart();
  modified.advance(MINUTE);
  await modified.tick();
  assert.equal(modified.deliveries.length, 1);
  assert.equal(modified.snapshot()[0][1].pending, null);
});

test('bounds one tick and uses the cheap profile summary outside due windows', async t => {
  const f = fixture(t, { summary: profile => ({ weekStart: profile?.weekStart }) });
  for (const uid of ['ana', 'bia', 'caio', 'dora']) {
    f.users.add(uid);
    f.destinations.set(uid, noticeDestination({ email: uid + '@account.example' }));
    f.profiles.set(uid, { workouts: [workout('2026-05-30')] });
  }
  f.at('2026-06-01T17:59:59Z');
  await f.tick();
  assert.equal(f.reads(), 0);
  f.at(OPEN);
  await f.tick();
  assert.equal(f.deliveries.length, 3);
  await f.tick();
  assert.equal(f.deliveries.length, 4);
  await f.tick();
  assert.equal(f.deliveries.length, 4);
});

test('corrupted queue fails closed instead of creating generic duplicates', async t => {
  const f = fixture(t);
  f.destinations.set('ana', noticeDestination());
  fs.writeFileSync(f.file, '{');
  f.restart();
  await f.tick();
  assert.equal(f.raw(), '{');
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.errors, [['store']]);
});
