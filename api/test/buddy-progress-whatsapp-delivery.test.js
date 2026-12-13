import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBuddyProgressWhatsAppDelivery } from '../coach/buddy/progress-whatsapp-delivery.js';

const digestKey = 'buddy-whatsapp-fixture-key';
const to = '+15550101010';
const other = '+15550102020';
const messageId = 'wamid.first-whatsapp-notice';
const closedAt = Date.parse('2026-06-01T21:00:00Z');
const accepted = { outcome: 'accepted', messageId };
const destination = (settings = {}) => ({ to, cadence: 'both', timeZone: 'America/Sao_Paulo',
  since: { week: 0, month: 0 }, ...settings });
const savedWorkout = { d: '2026-05-31', title: 'treino confidencial', entries: [{ recoveryNotes: 'notas privadas' }] };
const profile = (...workouts) => ({ weekStart: 1, workouts });

function fixture(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-whatsapp-queue-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const calls = [];
  const errors = [];
  const contacts = new Map([['ana', destination()]]);
  const profiles = new Map([['ana', profile(savedWorkout)]]);
  let now = closedAt;
  let delivery = () => accepted;
  const config = {
    dataDir, digestKey, userIds: () => contacts.keys(), destinationFor: uid => contacts.get(uid),
    readState: uid => profiles.get(uid), now: () => now, enabled: () => true,
    onError: reason => errors.push(reason),
    deliver: (request, options) => {
      calls.push({ request, signal: options.signal });
      return delivery(request, options);
    },
  };
  const make = options => createBuddyProgressWhatsAppDelivery({ ...config, ...overrides, ...options });
  const state = () => new Map(JSON.parse(fs.readFileSync(file, 'utf8')).accounts);
  const row = () => state().get('ana');
  return { make, queue: make(), calls, contacts, profiles, errors, file, state, row,
    at: at => { now = typeof at === 'string' ? Date.parse(at) : at; }, send: fn => { delivery = fn; } };
}

test('closes the local calendar periods, coalesces coincident dates and persists a claim before transport', async t => {
  const f = fixture(t);
  f.at(closedAt - 1);
  await f.queue.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file), false);

  let claim;
  f.send(() => { claim = f.row(); return accepted; });
  f.at(closedAt);
  await f.queue.tick();
  assert.deepEqual(claim.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
  assert.deepEqual(claim.attempts.map(item => item.status), ['ambiguous']);
  assert.deepEqual(f.calls.map(call => call.request), [{ to }]);
  assert.deepEqual(f.row().attempts.map(item => item.status), ['accepted']);
  const contents = fs.readFileSync(f.file, 'utf8');
  for (const privateValue of [to, messageId, 'treino confidencial', 'notas privadas']) assert.equal(contents.includes(privateValue), false);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);

  await f.queue.tick();
  await f.make().tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test('retains monthly cadence while plan access restricts the month and never repeats the week on reactivation', async t => {
  let monthly = false;
  const f = fixture(t, { allowMonth: () => monthly });
  await f.queue.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.contacts.get('ana').cadence, 'both');
  assert.deepEqual(f.row().attemptedThrough, { week: '2026-05-31', month: null });

  monthly = true;
  const restarted = f.make();
  await restarted.tick();
  await restarted.tick();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.row().attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
});

test('rechecks the verified plan after preparing the dates and claims only the allowed week', async t => {
  let monthly = true;
  const f = fixture(t, {
    allowMonth: () => monthly,
    readSummary: () => ({ weekStart: 1 }),
    readState: () => { monthly = false; return profile(savedWorkout); },
  });
  await f.queue.tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.row().attemptedThrough, { week: '2026-05-31', month: null });
});

test('is disabled by default and skips new opt-ins, invalid contacts and periods without saved workouts', async t => {
  const f = fixture(t, { enabled: undefined });
  await f.queue.tick();
  assert.equal(f.queue.onStatus({ messageId, status: 'delivered', from: to }), false);
  assert.equal(fs.existsSync(f.file), false);
  const queue = f.make({ enabled: () => true });

  f.contacts.set('ana', destination({ since: { week: closedAt, month: closedAt } }));
  await queue.tick();
  f.contacts.set('ana', destination({ to: 'wrong-recipient' }));
  await queue.tick();
  f.contacts.set('ana', destination());
  f.profiles.set('ana', profile({ d: '2026-06-01' }, { d: '2026-05-40' }, { d: '2026-04-30' }));
  await queue.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file), false);
});

test('honors quiet time and a pause in the selected time zone and skips the expired catch-up window', async t => {
  const f = fixture(t);
  const reminderPolicy = { quiet: { on: true, from: '18:00', to: '19:00' } };
  f.profiles.set('ana', { ...profile(savedWorkout), reminderPolicy });
  await f.queue.tick();
  assert.equal(f.calls.length, 0);
  f.profiles.set('ana', { ...profile(savedWorkout), reminderPolicy: { ...reminderPolicy, pauseUntil: Date.parse('2026-06-02T00:00:00Z') } });
  f.at('2026-06-01T22:10:00Z');
  await f.queue.tick();
  assert.equal(f.calls.length, 0);
  f.at('2026-06-02T00:00:00Z');
  await f.queue.tick();
  assert.equal(f.calls.length, 1);

  f.contacts.set('caio', destination({ to: other }));
  f.profiles.set('caio', profile(savedWorkout));
  f.at('2026-06-03T03:00:00Z');
  await f.queue.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().has('caio'), false);
});

test('uses the lightweight summary only to shortlist and rereads the full workout dates for delivery', async t => {
  const reads = [];
  const f = fixture(t, { readSummary: uid => { reads.push(uid); return { weekStart: 1 }; } });
  f.profiles.set('ana', profile({ d: '2026-05-03' }));
  await f.queue.tick();
  assert.deepEqual(reads, ['ana']);
  assert.deepEqual(f.row().attemptedThrough, { week: null, month: '2026-05-31' });
  assert.equal(f.calls.length, 1);
});

test('classifies permanent refusal and uncertain delivery without attempting those periods again after a restart', async t => {
  const f = fixture(t);
  f.contacts.set('caio', destination({ to: other }));
  f.profiles.set('caio', profile(savedWorkout));
  f.send(({ to: phone }) => {
    if (phone === other) throw new Error(phone);
    return { outcome: 'rejected', code: 'provider-refused', hidden: phone };
  });
  await f.queue.tick();
  const persisted = f.state();
  assert.equal(persisted.get('ana').attempts[0].status, 'rejected');
  assert.equal(persisted.get('caio').attempts[0].status, 'ambiguous');
  assert.deepEqual(f.errors, ['send']);
  await f.make().tick();
  assert.equal(f.calls.length, 2);
});

test('a restart before acknowledgement sees the on-disk claim and never dispatches it again', async t => {
  const f = fixture(t);
  let finish;
  f.send(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.queue.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.row().attempts[0].status, 'ambiguous');
  const restarted = f.make();
  await restarted.tick();
  assert.equal(f.calls.length, 1);
  finish({ outcome: 'ambiguous', code: 'timeout' });
  await pending;
});

test('uses only an early status from the matching destination and discards unacknowledged provider IDs', async t => {
  const f = fixture(t);
  const events = [];
  f.send(() => {
    events.push(f.queue.onStatus({ messageId, status: 'read' }));
    events.push(f.queue.onStatus({ messageId, status: 'read', from: other }));
    events.push(f.queue.onStatus({ messageId, status: 'DELIVERED', from: to }));
    events.push(f.queue.onStatus({ messageId, status: 'SENT', from: to }));
    for (let index = 0; index < 4; index++) {
      events.push(f.queue.onStatus({ messageId: `wamid.unrelated-${index}`, status: 'read', from: to }));
    }
    return accepted;
  });
  await f.queue.tick();
  assert.deepEqual(events, [false, false, true, true, true, true, true, false]);
  assert.deepEqual(f.row().attempts.map(item => item.status), ['delivered']);
  assert.equal(f.queue.onStatus({ messageId: 'wamid.unrelated-1', status: 'read', from: to }), false);
});

test('matches post-restart receipts by provider ID and observes monotonic status, including refusal', async t => {
  const f = fixture(t);
  await f.queue.tick();
  const restarted = f.make();
  assert.equal(restarted.onStatus(null), false);
  for (const invalid of [
    { messageId, status: 'read', from: other }, { messageId, status: 'read', from: '15550101010' },
    { messageId: 'wamid.wrong-id', status: 'read', from: to }, { messageId, status: 'unknown', from: to },
  ]) assert.equal(restarted.onStatus(invalid), false);
  assert.equal(f.row().attempts[0].status, 'accepted');
  assert.equal(restarted.onStatus({ messageId, status: 'SENT', from: to }), true);
  assert.equal(f.row().attempts[0].status, 'sent');
  assert.equal(restarted.onStatus({ messageId, status: 'rejected' }), true);
  assert.equal(restarted.onStatus({ messageId, status: 'SENT' }), true);
  assert.equal(f.row().attempts[0].status, 'failed');
  assert.equal(restarted.onStatus({ messageId, status: 'READ', from: to }), true);
  assert.equal(restarted.onStatus({ messageId, status: 'FAILED', from: to }), true);
  assert.equal(restarted.onStatus({ messageId, status: 'DELIVERED', from: to }), true);
  assert.equal(f.row().attempts[0].status, 'read');
});

test('a paused queue rejects receipts when the current verified number differs from the attempt', async t => {
  const f = fixture(t);
  await f.queue.tick();
  f.contacts.set('ana', destination({ to: other }));
  const paused = f.make({ enabled: () => false });
  assert.equal(paused.onStatus({ messageId, status: 'delivered', from: to }), false);
  assert.equal(paused.onStatus({ messageId, status: 'delivered', from: other }), false);
  assert.equal(f.row().attempts[0].status, 'accepted');

  f.at('2026-06-08T21:00:00Z');
  f.profiles.set('ana', profile({ d: '2026-06-07' }));
  await paused.tick();
  assert.equal(f.calls.length, 1);
});

test('keeps an earlier status received during a new outbound request and records both acknowledgements', async t => {
  const f = fixture(t);
  await f.queue.tick();
  const nextId = 'wamid.next-whatsapp-notice';
  f.at('2026-06-08T21:00:00Z');
  f.profiles.set('ana', profile({ d: '2026-06-07' }));
  let statusUpdated;
  f.send(() => {
    statusUpdated = f.queue.onStatus({ messageId, status: 'read', from: to });
    return { outcome: 'accepted', messageId: nextId };
  });
  await f.queue.tick();
  assert.equal(statusUpdated, true);
  assert.deepEqual(f.row().attempts.map(item => item.status), ['read', 'accepted']);
  assert.deepEqual(f.row().attemptedThrough, { week: '2026-06-07', month: '2026-05-31' });
});

test('opt-out aborts an in-flight call, clears recipient correlation, and keeps the completed period claimed', async t => {
  const f = fixture(t);
  let finish;
  f.send(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.queue.tick();
  assert.equal(f.calls.length, 1);
  f.contacts.delete('ana');
  f.queue.invalidate('ana');
  assert.equal(f.calls[0].signal.aborted, true);
  f.contacts.set('ana', destination({ to: other }));
  finish(accepted);
  await pending;
  assert.deepEqual(f.row().attempts, []);
  assert.equal(f.queue.onStatus({ messageId, status: 'read', from: to }), false);
  await f.make().tick();
  assert.equal(f.calls.length, 1);
});

test('account removal leaves no retained status even if the in-flight request returns after deletion', async t => {
  const f = fixture(t);
  let finish;
  f.send(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.queue.tick();
  f.contacts.delete('ana');
  f.profiles.delete('ana');
  f.queue.removeUser('ana');
  assert.equal(f.calls[0].signal.aborted, true);
  finish(accepted);
  await pending;
  assert.equal(f.state().size, 0);
  assert.equal(f.queue.onStatus({ messageId, status: 'delivered' }), false);
});

test('reports a receipt persistence failure so the signed callback can be retried', async t => {
  const f = fixture(t);
  await f.queue.tick();
  const snapshot = fs.readFileSync(f.file);
  fs.writeFileSync(f.file, '{');
  const restarted = f.make();
  const receipt = { messageId, status: 'delivered', from: to };
  assert.throws(() => restarted.onStatus(receipt), /receipt storage unavailable/);
  fs.writeFileSync(f.file, snapshot);
  assert.equal(restarted.onStatus(receipt), true);
  assert.equal(f.row().attempts[0].status, 'delivered');
  assert.equal(f.calls.length, 1);
});
