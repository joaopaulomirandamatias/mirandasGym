import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPushLockTests } from '../push-lock-test.js';

const T0 = Date.parse('2026-12-13T12:00:00Z');
const DELAY_MS = 20_000;
const LIFETIME_MS = 5 * 60_000;
const ANA = { uid: 'ana', sessionKey: 'session-ana-1', deviceId: 'browser-one' };
const SECOND_SESSION = { ...ANA, sessionKey: 'session-ana-2' };

function fixture(options = {}) {
  let time = T0;
  const timers = new Set();
  const pushTests = createPushLockTests({
    now: () => time,
    schedule(run, delay) {
      const handle = { at: time + delay, run, unref() { handle.unreferenced = true; } };
      timers.add(handle);
      return handle;
    },
    cancel: handle => timers.delete(handle),
    ...options,
  });

  return {
    ...pushTests, timers,
    start: (owner = ANA, hooks = {}) => pushTests.start({ ...owner, validate: () => true, deliver: () => true, ...hooks }),
    advance(ms) {
      const through = time + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > through) break;
        time = next.at;
        timers.delete(next);
        next.run();
      }
      time = through;
    },
  };
}

test('waits exactly 20 seconds, rechecks the target and deduplicates a request from the same session', async () => {
  const h = fixture();
  const calls = [];
  const first = h.start(ANA, {
    validate: () => { calls.push('validate'); return true; },
    deliver: () => { calls.push('deliver'); return true; },
  });
  const { id } = first;
  const query = { ...ANA, id };
  assert.match(id, /^[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(first, { id, state: 'scheduled', scheduledAt: T0 + DELAY_MS });
  first.state = 'accepted';
  const repeated = h.start(ANA, { deliver: () => { calls.push('wrong'); return false; } });
  assert.deepEqual(repeated, { id, state: 'scheduled', scheduledAt: T0 + DELAY_MS });
  assert.equal(h.timers.size, 2);
  assert.ok([...h.timers].every(handle => handle.unreferenced));
  assert.equal(h.start(SECOND_SESSION), null);
  assert.equal(h.read({ ...query, sessionKey: SECOND_SESSION.sessionKey }), null);
  assert.equal(h.stop({ ...query, sessionKey: SECOND_SESSION.sessionKey }), null);
  assert.equal(h.read({ ...query, uid: 'bia' }), null);

  h.advance(DELAY_MS - 1);
  assert.deepEqual(calls, []);
  assert.equal(h.read(query).state, 'scheduled');
  h.advance(1);
  assert.deepEqual(calls, ['validate', 'deliver']);
  await Promise.resolve();
  assert.deepEqual(h.read(query), { id, state: 'accepted', scheduledAt: T0 + DELAY_MS });
});

test('finds the newest unexpired test for exactly one session and browser without scheduling anything', () => {
  const h = fixture();
  let delivered = 0;
  const original = h.start(ANA, { deliver: () => { delivered++; return true; } });
  h.stop({ ...ANA, id: original.id });
  const newest = h.start(ANA, { deliver: () => { delivered++; return true; } });
  assert.notEqual(newest.id, original.id);
  const timers = h.timers.size;
  assert.deepEqual(h.readLatest(ANA), newest);
  assert.equal(h.readLatest(SECOND_SESSION), null);
  assert.equal(h.readLatest({ ...ANA, deviceId: 'browser-two' }), null);
  assert.equal(h.readLatest({ ...ANA, uid: 'bia' }), null);
  assert.equal(h.timers.size, timers);
  assert.equal(delivered, 0);
  assert.equal(h.stop({ ...ANA, id: newest.id }).state, 'cancelled');
  assert.deepEqual(h.readLatest(ANA), { ...newest, state: 'cancelled' });
  h.advance(LIFETIME_MS);
  assert.equal(h.readLatest(ANA), null);
  assert.equal(delivered, 0);
});

test('cancels scheduled diagnostics within the chosen session or account', async () => {
  const h = fixture();
  const delivered = [];
  const scheduleFor = owner => {
    const { id } = h.start(owner, { deliver: () => { delivered.push(owner.deviceId); return true; } });
    return { ...owner, id };
  };
  const first = scheduleFor(ANA);
  const sibling = scheduleFor({ ...ANA, deviceId: 'browser-two' });
  const differentSession = scheduleFor({ ...SECOND_SESSION, deviceId: 'browser-three' });
  const otherAccount = scheduleFor({ ...ANA, uid: 'bia' });
  assert.equal(h.stop(first).state, 'cancelled');
  assert.equal(h.stop(first).state, 'cancelled');
  h.stopSession(ANA.uid, ANA.sessionKey);
  assert.equal(h.read(sibling).state, 'cancelled');
  assert.equal(h.read(differentSession).state, 'scheduled');
  h.stopUser(ANA.uid);
  assert.equal(h.read(differentSession).state, 'cancelled');
  assert.equal(h.read(otherAccount).state, 'scheduled');

  h.advance(DELAY_MS);
  await Promise.resolve();
  assert.deepEqual(delivered, [otherAccount.deviceId]);
  assert.equal(h.read(otherAccount).state, 'accepted');
});

test('does not claim to cancel a send that has already started or leak its ID to a different session', async () => {
  const h = fixture();
  let respond;
  const { id } = h.start(ANA, { deliver: () => new Promise(resolve => { respond = resolve; }) });
  const query = { ...ANA, id };
  h.advance(DELAY_MS);
  assert.equal(h.read(query).state, 'sending');
  assert.equal(h.start(ANA).id, id);
  assert.equal(h.start(SECOND_SESSION), null);
  assert.equal(h.stop(query).state, 'sending');
  h.stopSession(ANA.uid, ANA.sessionKey);
  h.stopUser(ANA.uid);
  assert.equal(h.read(query).state, 'sending');
  respond(true);
  await Promise.resolve();
  assert.equal(h.read(query).state, 'accepted');
  assert.equal(h.stop(query).state, 'accepted');
  assert.notEqual(h.start(SECOND_SESSION).id, id);
});

test('treats revocation or an error in validation as cancellation before sending', () => {
  for (const validate of [() => false, () => { throw new Error('unavailable'); }]) {
    const h = fixture();
    let calls = 0;
    const { id } = h.start(ANA, { validate, deliver: () => { calls++; return true; } });
    h.advance(DELAY_MS);
    assert.equal(h.read({ ...ANA, id }).state, 'cancelled');
    assert.equal(calls, 0);
  }
});

test('counts only an explicit positive response from the push service as accepted', async () => {
  for (const deliver of [() => false, () => null, () => 'accepted', async () => { throw new Error('unavailable'); }]) {
    const h = fixture();
    const { id } = h.start(ANA, { deliver });
    h.advance(DELAY_MS);
    await Promise.resolve();
    assert.equal(h.read({ ...ANA, id }).state, 'not-accepted');
  }
});

test('bounds storage even when a provider stalls and discards its result after expiry', async () => {
  const h = fixture({ maxJobs: 2 });
  let respond;
  const { id } = h.start(ANA, { deliver: () => new Promise(resolve => { respond = resolve; }) });
  const query = { ...ANA, id };
  const completed = h.start({ ...ANA, deviceId: 'browser-two' });
  assert.equal(h.start({ ...ANA, deviceId: 'browser-three' }), null);
  h.advance(DELAY_MS);
  await Promise.resolve();
  assert.equal(h.read(query).state, 'sending');
  assert.equal(h.read({ ...ANA, id: completed.id }).state, 'accepted');
  h.advance(LIFETIME_MS - DELAY_MS - 1);
  assert.equal(h.read(query).state, 'sending');
  h.advance(1);
  assert.equal(h.read(query), null);
  assert.equal(h.read({ ...ANA, id: completed.id }), null);
  assert.equal(h.timers.size, 0);
  const replacement = h.start(SECOND_SESSION);
  assert.notEqual(replacement.id, id);
  respond(true);
  await Promise.resolve();
  assert.equal(h.read(query), null);
  assert.equal(h.read({ ...SECOND_SESSION, id: replacement.id }).state, 'scheduled');
});

test('an expired status does not free transport capacity until the outstanding send ends', async () => {
  const h = fixture({ maxJobs: 1 });
  let respond;
  const { id } = h.start(ANA, { deliver: () => new Promise(resolve => { respond = resolve; }) });
  h.advance(DELAY_MS);
  h.advance(LIFETIME_MS);
  assert.equal(h.read({ ...ANA, id }), null);
  assert.equal(h.start(SECOND_SESSION), null);
  respond(false);
  await Promise.resolve();
  assert.equal(h.start(SECOND_SESSION).state, 'scheduled');
});
