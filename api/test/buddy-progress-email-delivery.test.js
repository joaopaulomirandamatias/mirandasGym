import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressEmailDelivery } from '../coach/buddy/progress-email-delivery.js';
import { createProgressEmailTransport } from '../coach/buddy/progress-email-transport.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ORIGIN = 'https://budboost.example/treino';
const EMAIL = 'ana@account.example';
const OTHER = 'outra@account.example';
const OPEN = '2026-06-01T18:00:00Z';
const BEFORE = Date.parse('2026-05-30T12:00:00Z');
const CONSENT = Buffer.alloc(16, 19).toString('base64url');
const NEW_CONSENT = Buffer.alloc(16, 11).toString('base64url');
const GENERATION = 'a'.repeat(64);
const messageId = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const deliveryEvent = (delivery, options = {}) => ({
  jobKey: delivery.idempotencyKey, messageId: messageId(1), status: 'delivered', occurredAt: Date.parse(OPEN), ...options,
});
const sent = () => ({ outcome: 'sent', messageId: 'id' });
const transient = () => ({ outcome: 'transient', code: 'timeout' });
const noticeDestination = (overrides = {}) => ({
  email: EMAIL, cadence: 'both', timeZone: 'UTC', since: { week: BEFORE, month: BEFORE },
  verifiedAt: BEFORE - MINUTE, receiptGeneration: GENERATION, ...overrides,
});
const workout = d => ({ d, name: 'private training record', weight: 85, entries: [{ notes: 'private medical note' }] });

function fixture(t, { send = sent, summary, allowMonth, receiptsEnabled, onDelivery } = {}) {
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
    file, digestKey, users, destinations, profiles, deliveries, errors,
    snapshot: () => JSON.parse(fs.readFileSync(file, 'utf8')).accounts,
    raw: () => fs.readFileSync(file, 'utf8'),
    at: iso => { at = Date.parse(iso); },
    advance: ms => { at += ms; },
    flag: value => { active = value; },
    tick: () => worker.tick(),
    onStatus: event => worker.onStatus(event),
    invalidate: uid => worker.invalidate(uid),
    recheckDestination: uid => worker.recheckDestination(uid),
    remove: uid => worker.removeUser(uid),
    reads: () => reads,
    restart: (origin = ORIGIN, sender) => { worker = createBuddyProgressEmailDelivery({ ...dependencies, origin, sender }); },
  };
  const dependencies = {
    dataDir, digestKey, now: () => at, enabled: () => active,
    allowMonth, receiptsEnabled,
    userIds: () => [...users], accountExists: uid => users.has(uid),
    destinationFor: uid => users.has(uid) ? destinations.get(uid) : null,
    readState: uid => { reads++; return profiles.get(uid); },
    readSummary: summary ? uid => summary(profiles.get(uid)) : undefined,
    deliver: async (message, { signal }) => {
      deliveries.push(message);
      return send(h, message, signal);
    },
    onDelivery: (uid, activity) => onDelivery?.(h, uid, activity),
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

test('a change to the configured sender preserves a late receipt without sending a different envelope', async t => {
  const firstSender = 'Buddy <fixture-sender@example.test>';
  const nextSender = 'BudBoost <fixture-sender@example.test>';
  const envelopes = [];
  const makeTransport = from => createProgressEmailTransport({ apiKey: 'fixture-key', from,
    async fetchImpl(url, request) {
      assert.equal(url, 'https://api.resend.com/emails');
      envelopes.push({ key: request.headers['idempotency-key'], body: JSON.parse(request.body) });
      throw new Error('simulated lost Resend response');
    } });
  let transport = makeTransport(firstSender);
  const f = fixture(t, { receiptsEnabled: () => true, send: (_h, message, signal) => transport(message, { signal }) });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  f.restart(ORIGIN, firstSender);
  await f.tick();
  const pending = f.snapshot()[0][1].pending;
  assert.match(pending.senderFingerprint, /^[0-9a-f]{64}$/);
  assert.ok(!f.raw().includes('fixture-sender@example.test'));

  f.restart(ORIGIN, firstSender);
  f.advance(MINUTE);
  await f.tick();
  assert.equal(envelopes.length, 2);
  assert.deepEqual(envelopes[0], envelopes[1]);
  assert.equal(envelopes[0].body.from, firstSender);

  transport = makeTransport(nextSender);
  f.restart(ORIGIN, nextSender);
  f.advance(5 * MINUTE);
  await f.tick();
  assert.equal(envelopes.length, 2);
  const closed = f.snapshot()[0][1];
  assert.equal(closed.pending, null);
  assert.equal(closed.attemptedThrough.week, '2026-05-31');
  assert.equal(closed.awaitingReceipts[0].jobKey, pending.idempotencyKey);

  f.restart(ORIGIN, nextSender);
  f.flag(false);
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), true);
  const delivered = f.snapshot()[0][1];
  assert.equal(delivered.receipts[0].status, 'delivered');
  assert.deepEqual(delivered.attemptedThrough, closed.attemptedThrough);
  f.flag(true);
  await f.tick();
  assert.equal(envelopes.length, 2);
});

test('tracks persisted attempts, acceptance and correlated provider receipts with stable opaque message identity', async t => {
  const events = [];
  const providerId = '12345678-abcd-4000-8000-0000000000ab';
  const f = fixture(t, {
    receiptsEnabled: () => true,
    send: h => h.deliveries.length === 1 ? transient() : { outcome: 'sent', messageId: providerId.toUpperCase() },
    onDelivery(h, uid, event) {
      const [[, row]] = h.snapshot();
      events.push({ uid, event, attempts: row.pending?.attempts, receipt: row.receipts?.at(-1)?.status, sends: h.deliveries.length });
    },
  });
  f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
  await f.tick();
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  const [first] = f.deliveries;
  const { idempotencyKey: attemptKey } = first;
  const attempted = { attemptKey, status: 'attempted', periods: [
    { period: 'week', start: '2026-05-25', through: '2026-05-31' },
    { period: 'month', start: '2026-05-01', through: '2026-05-31' },
  ] };
  const messageKey = events[2].event.messageKey;
  assert.match(messageKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(events, [
    { uid: 'ana', event: attempted, attempts: 1, receipt: undefined, sends: 0 },
    { uid: 'ana', event: attempted, attempts: 2, receipt: undefined, sends: 1 },
    { uid: 'ana', event: { attemptKey, status: 'accepted', messageKey }, attempts: undefined, receipt: 'accepted', sends: 2 },
  ]);

  f.flag(false);
  f.restart();
  const delivered = deliveryEvent(first, { messageId: providerId });
  assert.equal(f.onStatus(delivered), true);
  assert.equal(f.onStatus(delivered), true);
  assert.equal(f.onStatus({ ...delivered, messageId: messageId(2) }), false);
  assert.equal(f.onStatus({ ...delivered, status: 'bounced', occurredAt: delivered.occurredAt + MINUTE }), true);
  assert.equal(f.onStatus(delivered), true);
  assert.deepEqual(events.slice(3).map(({ event, receipt }) => [event, receipt]), [
    [{ attemptKey, status: 'delivered', messageKey }, 'delivered'],
    [{ attemptKey, status: 'failed', messageKey }, 'bounced'],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /@|consent|private|12345678-abcd/i);

  f.flag(true);
  f.at('2026-06-08T18:00:00Z');
  f.profiles.get('ana').workouts.push(workout('2026-06-07'));
  await f.tick();
  const later = events.at(-1).event;
  assert.equal(later.status, 'accepted');
  assert.notEqual(later.attemptKey, attemptKey);
  assert.equal(later.messageKey, messageKey, 'same provider UUID is never counted as two messages');
});

test('separates a definite initial refusal from an ambiguous attempt and later receipt', async t => {
  const refusal = { outcome: 'permanent', code: 'provider-refused' };
  for (const first of [refusal, transient(), { outcome: 'permanent', code: 'idempotency-conflict' }]) {
    await t.test(first.code, async sub => {
      const events = [];
      const f = fixture(sub, {
        receiptsEnabled: () => true,
        send: h => h.deliveries.length === 1 ? first : refusal,
        onDelivery: (_h, _uid, event) => events.push(event),
      });
      f.destinations.set('ana', noticeDestination());
      await f.tick();
      f.advance(MINUTE);
      await f.tick();
      const [message] = f.deliveries;
      assert.ok(events.every(event => event.attemptKey === message.idempotencyKey));
      if (first === refusal) {
        assert.deepEqual(events.map(event => event.status), ['attempted', 'rejected']);
        assert.equal(events.at(-1).messageKey, undefined);
        assert.equal(f.onStatus(deliveryEvent(message)), false);
      } else if (first.outcome === 'transient') {
        assert.deepEqual(events.map(event => event.status), ['attempted', 'attempted']);
        assert.equal(f.onStatus(deliveryEvent(message)), true);
        assert.equal(events.at(-1).status, 'delivered');
        assert.match(events.at(-1).messageKey, /^[a-f0-9]{64}$/);
      } else assert.deepEqual(events.map(event => event.status), ['attempted']);
    });
  }
});

test('allows delivery and durable receipts when tracking observers fail, but counts nothing before a durable write', async t => {
  const statuses = [];
  const f = fixture(t, {
    receiptsEnabled: () => true,
    send: () => ({ outcome: 'sent', messageId: messageId(1) }),
    onDelivery(_h, _uid, { status }) {
      statuses.push(status);
      if (status === 'attempted') throw new Error('metrics failure');
      return Promise.reject(new Error('metrics unavailable'));
    },
  });
  f.destinations.set('ana', noticeDestination());
  const staging = f.file + '.tmp';
  fs.mkdirSync(staging);
  await f.tick();
  assert.deepEqual(statuses, []);
  assert.equal(f.deliveries.length, 0);
  fs.rmdirSync(staging);
  await f.tick();
  assert.deepEqual(statuses, ['attempted', 'accepted']);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'accepted');

  const event = deliveryEvent(f.deliveries[0]);
  fs.mkdirSync(staging);
  assert.throws(() => f.onStatus(event), { code: 'EISDIR' });
  assert.deepEqual(statuses, ['attempted', 'accepted']);
  fs.rmdirSync(staging);
  assert.equal(f.onStatus(event), true);
  assert.deepEqual(statuses, ['attempted', 'accepted', 'delivered']);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
});

test('records an untracked provider acceptance without inferring delivery', async t => {
  const events = [];
  const f = fixture(t, {
    send: () => ({ outcome: 'sent', messageId: messageId(1) }),
    onDelivery: (_h, _uid, event) => events.push(event),
  });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), false);
  assert.deepEqual(events.map(event => event.status), ['attempted', 'accepted']);
  assert.match(events.at(-1).messageKey, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(f.snapshot()[0][1], 'receipts'), false);
});

test('sends only the week while a monthly preference is restricted and leaves the month eligible for reactivation', async t => {
  let monthly = false;
  const f = fixture(t, { allowMonth: () => monthly });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.match(f.deliveries[0].text, /period=week/);
  assert.deepEqual(f.snapshot()[0][1].attemptedThrough, { week: '2026-05-31', month: null });

  monthly = true;
  f.restart();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.deliveries.map(message => /period=(week|month)/.exec(message.text)?.[1]), ['week', 'month']);
  assert.deepEqual(f.snapshot()[0][1].attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
});

test('cancels an immutable legacy combined retry on downgrade without discarding its attempt marks', async t => {
  let monthly = true;
  const f = fixture(t, { allowMonth: () => monthly, send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const { pending: job } = f.snapshot()[0][1];
  assert.deepEqual(job.periods.map(row => row.period), ['week', 'month']);
  assert.equal(Object.hasOwn(job, 'totals'), false);

  monthly = false;
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(f.snapshot()[0][1], { attemptedThrough: { week: '2026-05-31', month: '2026-05-31' }, pending: null });
  monthly = true;
  await f.tick();
  assert.equal(f.deliveries.length, 1);
});

test('continues an immutable weekly retry while monthly access is unavailable', async t => {
  const f = fixture(t, { allowMonth: () => { throw new Error('plan lookup failed'); }, send: h => h.deliveries.length === 1 ? transient() : sent() });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  assert.deepEqual(f.snapshot()[0][1].pending.periods.map(row => row.period), ['week']);
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
  assert.deepEqual(f.deliveries[1], f.deliveries[0]);
  assert.deepEqual(f.errors, []);
});

test('drops a monthly retry while sending an independently eligible week when a late workout syncs', async t => {
  let monthly = true;
  const f = fixture(t, { allowMonth: () => monthly, send: h => h.deliveries.length === 1 ? transient() : sent() });
  f.destinations.set('ana', noticeDestination());
  f.profiles.set('ana', { workouts: [workout('2026-05-10')] });
  await f.tick();
  assert.deepEqual(f.snapshot()[0][1].pending.periods.map(row => row.period), ['month']);

  monthly = false;
  f.profiles.get('ana').workouts.push(workout('2026-05-29'));
  f.advance(MINUTE);
  await f.tick();
  assert.deepEqual(f.deliveries.map(message => /period=(week|month)/.exec(message.text)?.[1]), ['month', 'week']);
  assert.deepEqual(f.snapshot()[0][1].attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
});

test('rechecks monthly access before creating a claim for a combined first attempt', async t => {
  let checks = 0;
  const f = fixture(t, { allowMonth: () => ++checks === 1 });
  f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.match(f.deliveries[0].text, /period=week/);
  assert.deepEqual(f.snapshot()[0][1].attemptedThrough, { week: '2026-05-31', month: null });
});

test('adds only active days and sessions from the linked period, even when weekly and monthly notices coincide', async t => {
  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
  f.profiles.set('ana', { workouts: [
    workout('2026-05-31'), workout('2026-05-31'), workout('2026-05-27'), workout('2026-05-01'), workout('2026-06-01'),
  ] });
  await f.tick();
  const [{ text }] = f.deliveries;
  assert.match(text, /Seus registros somam 2 dias ativos e 3 sessões\./);
  assert.match(text, /period=week&start=2026-05-25/);
  assert.doesNotMatch(text, /private|85|account\.example|2026-05-01|duração|comparação/i);
  const queue = JSON.parse(f.raw());
  assert.equal(queue.version, 1);
  const pending = queue.accounts[0][1].pending;
  assert.deepEqual(pending.totals, { activeDays: 2, sessions: 3, consent: pending.totals.consent });
  assert.match(pending.totals.consent, /^[a-f0-9]{64}$/);
  assert.equal(f.raw().includes(CONSENT), false);
  assert.doesNotMatch(f.raw(), /ana@|private|account\.example|2026-06-01/);
});

test('an opted-in monthly retry uses the stored content and key even after the training profile was edited', async t => {
  const f = fixture(t, { send: h => h.deliveries.length === 1 ? transient() : sent() });
  f.destinations.set('ana', noticeDestination({ cadence: 'monthly', totalsConsent: CONSENT }));
  await f.tick();
  assert.match(f.deliveries[0].text, /1 dia ativo e 1 sessão\./);
  assert.match(f.deliveries[0].text, /period=month&start=2026-05-01/);
  f.profiles.set('ana', { workouts: [workout('2026-05-14'), workout('2026-05-18'), workout('2026-05-31')] });
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
  assert.deepEqual(f.deliveries[1], f.deliveries[0]);
  assert.equal(f.snapshot()[0][1].pending, null);
});

test('changing or revoking consent cancels a detailed retry without replaying the claimed periods', async t => {
  for (const totalsConsent of [undefined, NEW_CONSENT]) {
    const f = fixture(t, { send: transient });
    f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
    await f.tick();
    assert.match(f.deliveries[0].text, /1 dia ativo e 1 sessão/);
    f.destinations.set('ana', noticeDestination({ totalsConsent }));
    f.restart();
    f.advance(MINUTE);
    await f.tick();
    const row = f.snapshot()[0][1];
    assert.equal(row.pending, null);
    assert.deepEqual(row.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
    assert.equal(f.deliveries.length, 1);
    f.destinations.set('ana', noticeDestination({ totalsConsent: NEW_CONSENT }));
    f.restart();
    f.advance(MINUTE);
    await f.tick();
    assert.equal(f.deliveries.length, 1);
    assert.deepEqual(f.errors, []);
  }
});

test('an invalid consent stays link-only and the legacy v1 payload can be retried after activation', async t => {
  const f = fixture(t, { send: h => h.deliveries.length === 1 ? transient() : sent() });
  f.destinations.set('ana', noticeDestination({ totalsConsent: 'unexpected value' }));
  await f.tick();
  const { pending: job } = f.snapshot()[0][1];
  assert.equal(Object.hasOwn(job, 'totals'), false);
  assert.doesNotMatch(job.text, /dias? ativos?|sess(?:ão|ões)/);
  const legacyDigest = createHmac('sha256', f.digestKey).update(JSON.stringify([
    'buddy-progress-email-delivery', 'idempotency', 'ana', job.address, job.startedAt, job.timeZone,
    job.periods, job.subject, job.text,
  ])).digest('hex');
  assert.equal(job.idempotencyKey, legacyDigest);
  f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 2);
  assert.deepEqual(f.deliveries[1], f.deliveries[0]);
});

test('checks detailed retry shape and rebuilds the exact canonical copy before delivery', async t => {
  for (const tamper of [
    totals => { totals.activeDays = 8; }, totals => { totals.sessions = 0; },
    totals => { totals.sessions = 1.5; }, totals => { totals.consent = CONSENT; },
    totals => { totals.medicalNote = 'private'; },
  ]) {
    const f = fixture(t, { send: transient });
    f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
    await f.tick();
    const persisted = JSON.parse(f.raw());
    tamper(persisted.accounts[0][1].pending.totals);
    fs.writeFileSync(f.file, JSON.stringify(persisted));
    f.restart();
    f.advance(MINUTE);
    await f.tick();
    assert.equal(f.deliveries.length, 1);
    assert.deepEqual(f.errors, [['store']]);
  }

  const f = fixture(t, { send: transient });
  f.destinations.set('ana', noticeDestination({ totalsConsent: CONSENT }));
  await f.tick();
  const persisted = JSON.parse(f.raw());
  // Changing both the stored numbers and their description must still invalidate the original key.
  const job = persisted.accounts[0][1].pending;
  job.totals.sessions = 2;
  job.text = job.text.replace('1 sessão.', '2 sessões.');
  fs.writeFileSync(f.file, JSON.stringify(persisted));
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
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
  let optOutSignal;
  const f = fixture(t, { send: (h, _message, signal) => {
    optOutSignal = signal;
    h.destinations.delete('ana');
    h.recheckDestination('ana');
    return transient();
  } });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  assert.equal(optOutSignal.aborted, true);
  assert.equal(f.snapshot()[0][1].pending, null);
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);

  let deletionSignal;
  const deleted = fixture(t, { send: (h, _message, signal) => {
    deletionSignal = signal;
    h.users.delete('ana');
    h.remove('ana');
    return transient();
  } });
  deleted.destinations.set('ana', noticeDestination());
  await deleted.tick();
  assert.equal(deletionSignal.aborted, true);
  assert.deepEqual(deleted.snapshot(), []);
  deleted.restart();
  deleted.advance(MINUTE);
  await deleted.tick();
  assert.equal(deleted.deliveries.length, 1);
});

test('revoking totals interrupts the detailed request but leaves a link-only request eligible', async t => {
  for (const includeTotals of [true, false]) {
    let signal;
    let complete;
    const f = fixture(t, { send(_h, _message, activeSignal) {
      signal = activeSignal;
      return new Promise(resolve => { complete = resolve; });
    } });
    f.destinations.set('ana', noticeDestination(includeTotals ? { totalsConsent: CONSENT } : {}));
    const tick = f.tick();
    try {
      assert.equal(f.snapshot()[0][1].pending.totals !== undefined, includeTotals);
      f.destinations.set('ana', noticeDestination());
      f.recheckDestination('ana');
      assert.equal(signal.aborted, includeTotals);
      assert.equal(f.snapshot()[0][1].pending === null, includeTotals);
    } finally {
      complete?.(transient());
      await tick;
    }
    if (includeTotals) {
      f.restart();
      f.advance(MINUTE);
      await f.tick();
      assert.equal(f.deliveries.length, 1);
    }
    assert.deepEqual(f.errors, []);
  }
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

test('leaves a legacy v1 pending send unchanged when receipt tracking is enabled later', async t => {
  let tracking = false;
  const f = fixture(t, { send: h => h.deliveries.length === 1 ? transient() : sent(), receiptsEnabled: () => tracking });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const [first] = f.deliveries;
  const row = f.snapshot()[0][1];
  assert.equal(Object.hasOwn(first, 'trackReceipt'), false);
  assert.equal(Object.hasOwn(row.pending, 'trackReceipt'), false);
  assert.equal(Object.hasOwn(row, 'receipts'), false);
  assert.equal(f.onStatus(deliveryEvent(first)), false);
  tracking = true;
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.deepEqual(f.deliveries, [first, first]);
  assert.equal(f.onStatus(deliveryEvent(first)), false);
});

test('pins the delivery tag to the first attempt and preserves the body and key after the flag is turned off', async t => {
  let tracking = true;
  const f = fixture(t, { receiptsEnabled: () => tracking, send: h => h.deliveries.length === 1 ? transient()
    : { outcome: 'sent', messageId: messageId(1) } });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const [first] = f.deliveries;
  const job = f.snapshot()[0][1].pending;
  assert.equal(job.trackReceipt, true);
  assert.equal(first.trackReceipt, true);
  const legacy = createHmac('sha256', f.digestKey).update(JSON.stringify([
    'buddy-progress-email-delivery', 'idempotency', 'ana', job.address, job.startedAt, job.timeZone,
    job.periods, job.subject, job.text,
  ])).digest('hex');
  assert.notEqual(first.idempotencyKey, legacy);
  tracking = false;
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.deepEqual(f.deliveries, [first, first]);
  const row = f.snapshot()[0][1];
  assert.equal(row.pending, null);
  assert.equal(row.receipts[0].status, 'accepted');
  assert.equal(row.receipts[0].occurredAt, null);
  assert.equal(f.onStatus(deliveryEvent(first)), true);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
});

test('a signed receipt during an uncertain response closes the pending attempt before transport responds', async t => {
  let finish;
  const events = [];
  const f = fixture(t, {
    receiptsEnabled: () => true,
    send: () => new Promise(resolve => { finish = resolve; }),
    onDelivery: (_h, _uid, event) => events.push(event),
  });
  f.destinations.set('ana', noticeDestination());
  const tick = f.tick();
  const [first] = f.deliveries;
  assert.equal(f.snapshot()[0][1].pending.idempotencyKey, first.idempotencyKey);
  assert.equal(f.onStatus(deliveryEvent(first, { status: 'suppressed', raw: 'private webhook body', to: EMAIL })), true);
  assert.equal(f.snapshot()[0][1].pending, null);
  finish(transient());
  await tick;
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  const row = f.snapshot()[0][1];
  assert.equal(row.receipts[0].status, 'suppressed');
  assert.deepEqual(row.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
  assert.equal(f.deliveries.length, 1);
  assert.match(row.receipts[0].messageHash, /^[a-f0-9]{64}$/);
  assert.equal(f.raw().includes(messageId(1)), false);
  assert.doesNotMatch(f.raw(), /private|account\.example|@|subject|text/);
  assert.deepEqual(events.map(({ status }) => status), ['attempted', 'failed']);
  assert.equal(events[1].attemptKey, first.idempotencyKey);
  assert.match(events[1].messageKey, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(events), /private|account\.example|@|subject|text/);
});

test('recovers a tagged pending attempt from disk when the provider receipt comes before the retry', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const [first] = f.deliveries;
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(first)), true);
  f.restart();
  f.advance(MINUTE);
  await f.tick();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.snapshot()[0][1].pending, null);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
});

test('correlates a late receipt after the attempts or provider retry window end', async t => {
  for (const [reason, delays] of [
    ['attempts exhausted', [0, 1, 5, 30]],
    ['provider window expired', [0, 24 * 60]],
  ]) {
    await t.test(reason, async sub => {
      const f = fixture(sub, { receiptsEnabled: () => true, send: transient });
      f.destinations.set('ana', noticeDestination({ cadence: 'weekly', totalsConsent: CONSENT }));
      for (const delay of delays) {
        f.restart();
        f.advance(delay * MINUTE);
        await f.tick();
      }
      const [first] = f.deliveries;
      const attempts = delays.length === 4 ? 4 : 1;
      assert.deepEqual(f.deliveries, Array(attempts).fill(first));
      const row = f.snapshot()[0][1];
      assert.equal(row.pending, null);
      assert.equal(row.attemptedThrough.week, '2026-05-31');
      assert.deepEqual(row.receipts, []);
      assert.deepEqual(row.awaitingReceipts, [{ jobKey: first.idempotencyKey, position: 0 }]);
      assert.doesNotMatch(f.raw(), /private|account\.example|address|subject|text|totals|consent/);

      f.flag(false);
      f.restart();
      assert.equal(f.onStatus(deliveryEvent(first)), true);
      assert.equal(f.onStatus(deliveryEvent(first, { messageId: messageId(2) })), false);
      f.flag(true);
      f.restart();
      await f.tick();
      assert.equal(f.deliveries.length, attempts);
      assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
      assert.equal(Object.hasOwn(f.snapshot()[0][1], 'awaitingReceipts'), false);
    });
  }
});

test('a late weekly receipt remains eligible after adding a monthly summary or totals to future summaries', async t => {
  for (const [name, change] of [
    ['monthly summaries', { cadence: 'both', since: { week: BEFORE, month: Date.parse(OPEN) + DAY } }],
    ['totals', { totalsConsent: CONSENT }],
  ]) {
    await t.test(name, async sub => {
      const f = fixture(sub, { receiptsEnabled: () => true, send: transient });
      const initial = noticeDestination({ cadence: 'weekly', since: { week: BEFORE, month: null } });
      f.destinations.set('ana', initial);
      await f.tick();
      f.advance(DAY);
      await f.tick();
      const before = f.raw();
      assert.equal(f.snapshot()[0][1].awaitingReceipts.length, 1);
      f.destinations.set('ana', { ...initial, ...change });
      f.recheckDestination('ana');
      assert.equal(f.raw(), before);

      f.flag(false);
      f.restart();
      assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), true);
      assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
      assert.equal(f.snapshot()[0][1].attemptedThrough.week, '2026-05-31');
      f.flag(true);
      await f.tick();
      assert.equal(f.deliveries.length, 1);
    });
  }
});

test('a late receipt still requires every original period, time zone and any totals consent', async t => {
  for (const [name, change] of [
    ['removed month in a combined summary', { cadence: 'weekly', since: { week: BEFORE, month: null } }],
    ['replaced weekly consent', { since: { week: BEFORE + MINUTE, month: BEFORE } }],
    ['changed time zone', { timeZone: 'America/Sao_Paulo' }],
    ['revoked totals', { totalsConsent: undefined }],
    ['replaced totals consent', { totalsConsent: NEW_CONSENT }],
  ]) {
    await t.test(name, async sub => {
      const f = fixture(sub, { receiptsEnabled: () => true, send: transient });
      const initial = noticeDestination({ totalsConsent: CONSENT });
      f.destinations.set('ana', initial);
      await f.tick();
      f.advance(DAY);
      await f.tick();
      const event = deliveryEvent(f.deliveries[0]);
      const before = f.raw();
      assert.deepEqual(f.snapshot()[0][1].attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
      assert.equal(f.snapshot()[0][1].awaitingReceipts.length, 1);
      f.destinations.set('ana', { ...initial, ...change });
      f.flag(false);
      f.restart();
      // A missed queue cleanup must not open a new association under changed consent.
      assert.equal(f.onStatus(event), false);
      assert.equal(f.raw(), before);
      f.flag(true);
      f.recheckDestination('ana');
      const stored = f.snapshot()[0][1];
      assert.equal(Object.hasOwn(stored, 'awaitingReceipts'), false);
      assert.equal(Object.hasOwn(stored, 'awaitingBindings'), false);
      assert.deepEqual(stored.attemptedThrough, { week: '2026-05-31', month: '2026-05-31' });
      await f.tick();
      assert.equal(f.deliveries.length, 1);
    });
  }
});

test('keeps the exact old proof for a late receipt without inferring the scope of its periods', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: transient });
  const initial = noticeDestination({ cadence: 'weekly', since: { week: BEFORE, month: null } });
  f.destinations.set('ana', initial);
  await f.tick();
  f.advance(DAY);
  await f.tick();
  const old = JSON.parse(f.raw());
  const row = old.accounts[0][1];
  const { idempotencyKey: jobKey } = f.deliveries[0];
  const mac = (purpose, ...parts) => createHmac('sha256', f.digestKey).update(JSON.stringify([
    'buddy-progress-email-delivery', purpose, ...parts,
  ])).digest('hex');
  row.awaitingBindings = [[jobKey, mac('receipt-awaiting-binding', 'ana', jobKey, GENERATION,
    mac('address', EMAIL), 'weekly', 'UTC', BEFORE, null, null)]];
  fs.writeFileSync(f.file, JSON.stringify(old));
  f.restart();
  f.destinations.set('ana', { ...initial, cadence: 'both', since: { week: BEFORE, month: BEFORE + DAY } });
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), false);
  f.destinations.set('ana', initial);
  f.recheckDestination('ana');
  assert.deepEqual(f.snapshot()[0][1].awaitingBindings, row.awaitingBindings);
  f.flag(false);
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), true);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
});

test('revocation, changing the inbox and deleting the account clear unknown receipt associations', async t => {
  for (const mode of ['opt-out', 'address change', 'account removal']) {
    await t.test(mode, async sub => {
      const f = fixture(sub, { receiptsEnabled: () => true, send: transient });
      f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
      await f.tick();
      f.advance(24 * 60 * MINUTE);
      await f.tick();
      assert.equal(f.snapshot()[0][1].awaitingReceipts[0].jobKey, f.deliveries[0].idempotencyKey);
      if (mode === 'opt-out') f.destinations.delete('ana');
      else if (mode === 'address change') f.destinations.set('ana', noticeDestination({ email: OTHER }));
      else f.remove('ana');
      if (mode !== 'account removal') f.recheckDestination('ana');
      f.restart();
      assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), false);
      assert.equal(f.deliveries.length, 1);
    });
  }
});

test('unbound receipts require the same consent after a restart, independent of cleanup or the clock', async t => {
  for (const storage of ['pending', 'awaiting']) {
    await t.test(storage, async sub => {
      const f = fixture(sub, { receiptsEnabled: () => true, send: transient });
      const initial = noticeDestination({ cadence: 'weekly' });
      f.destinations.set('ana', initial);
      await f.tick();
      if (storage === 'awaiting') {
        f.advance(DAY);
        await f.tick();
      }
      const event = deliveryEvent(f.deliveries[0]);
      const previous = f.raw();
      f.flag(false);
      f.restart();
      for (const changed of [
        null, { ...initial, email: OTHER }, { ...initial, receiptGeneration: 'b'.repeat(64) },
      ]) {
        f.destinations.set('ana', changed);
        assert.equal(f.onStatus(event), false);
        assert.equal(f.raw(), previous);
      }
      f.destinations.set('ana', initial);
      assert.equal(f.onStatus(event), true);
      assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
      assert.equal(f.deliveries.length, 1);
    });
  }
});

test('keeps periods closed for legacy awaiting attempts without proof of the consent', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: transient });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  await f.tick();
  f.advance(DAY);
  await f.tick();
  const oldJournal = JSON.parse(f.raw());
  const [, row] = oldJournal.accounts[0];
  delete row.awaitingBindings;
  fs.writeFileSync(f.file, JSON.stringify(oldJournal));
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), false);
  assert.equal(f.snapshot()[0][1].attemptedThrough.week, '2026-05-31');
  await f.tick();
  assert.equal(f.deliveries.length, 1);
});

test('compares correlated receipt order and reports duplicates without a durable rewrite', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: () => ({ outcome: 'sent', messageId: messageId(1) }) });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const [first] = f.deliveries;
  const delivered = deliveryEvent(first, { occurredAt: Date.parse(OPEN) + MINUTE });
  assert.equal(f.onStatus(delivered), true);
  const inode = fs.statSync(f.file).ino;
  assert.equal(f.onStatus(delivered), true);
  assert.equal(f.onStatus({ ...delivered, occurredAt: Date.parse(OPEN), status: 'bounced' }), true);
  assert.equal(f.onStatus({ ...delivered, messageId: messageId(2), status: 'suppressed' }), false);
  assert.equal(f.onStatus({ ...delivered, jobKey: 'a'.repeat(64) }), false);
  assert.equal(f.onStatus({ ...delivered, messageId: 'not-a-uuid' }), false);
  assert.equal(f.onStatus({ ...delivered, occurredAt: -1 }), false);
  assert.equal(f.onStatus({ ...delivered, status: 'accepted' }), false);
  assert.equal(fs.statSync(f.file).ino, inode);
  assert.equal(f.onStatus({ ...delivered, status: 'bounced' }), true);
  assert.equal(f.onStatus(delivered), true);
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'bounced');
});

test('keeps earlier receipt updates made while a later job is in flight', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: h => {
    const deliveryNumber = h.deliveries.length;
    if (deliveryNumber === 2) assert.equal(h.onStatus(deliveryEvent(h.deliveries[0], { status: 'bounced' })), true);
    return { outcome: 'sent', messageId: messageId(deliveryNumber) };
  } });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  await f.tick();
  f.at('2026-06-08T18:00:00Z');
  f.profiles.get('ana').workouts.push(workout('2026-06-07'));
  await f.tick();
  const row = f.snapshot()[0][1];
  assert.equal(row.pending, null);
  assert.deepEqual(row.receipts.map(receipt => receipt.status), ['bounced', 'accepted']);
});

test('invalidation keeps earlier receipts but cannot revive a cancelled pending attempt or a removed account', async t => {
  let finish;
  const events = [];
  const f = fixture(t, {
    receiptsEnabled: () => true,
    send: h => h.deliveries.length === 1
      ? { outcome: 'sent', messageId: messageId(1) } : new Promise(resolve => { finish = resolve; }),
    onDelivery: (_h, _uid, event) => events.push(event),
  });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  await f.tick();
  f.at('2026-06-08T18:00:00Z');
  f.profiles.get('ana').workouts.push(workout('2026-06-07'));
  const tick = f.tick();
  const [first, second] = f.deliveries;
  f.destinations.delete('ana');
  f.invalidate('ana');
  assert.equal(f.onStatus(deliveryEvent(second, { messageId: messageId(2) })), false);
  finish({ outcome: 'sent', messageId: messageId(2) });
  await tick;
  const row = f.snapshot()[0][1];
  assert.equal(row.pending, null);
  assert.equal(row.attemptedThrough.week, '2026-06-07');
  assert.deepEqual(row.receipts.map(receipt => receipt.jobKey), [first.idempotencyKey]);
  assert.equal(f.onStatus(deliveryEvent(first)), true, 'an already linked receipt survives withdrawal');
  assert.equal(f.snapshot()[0][1].receipts[0].status, 'delivered');
  f.users.delete('ana');
  assert.equal(f.onStatus(deliveryEvent(first, { status: 'bounced' })), false, 'a deleted account cannot regain a receipt even before cleanup');
  f.remove('ana');
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(first)), false);
  assert.equal(f.onStatus(deliveryEvent(second, { messageId: messageId(2) })), false);
  assert.deepEqual(f.snapshot(), []);
  assert.deepEqual(events.map(({ attemptKey, status }) => [attemptKey, status]), [
    [first.idempotencyKey, 'attempted'], [first.idempotencyKey, 'accepted'], [second.idempotencyKey, 'attempted'],
    [first.idempotencyKey, 'delivered'],
  ]);
});

test('retains only the four most recent receipt associations per account', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: h =>
    h.deliveries.length === 2 ? transient() : { outcome: 'sent', messageId: messageId(h.deliveries.length) } });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  for (let week = 0; week < 5; week++) {
    const start = Date.parse(OPEN) + week * 7 * DAY;
    f.at(new Date(start).toISOString());
    f.profiles.get('ana').workouts.push(workout(new Date(start - DAY).toISOString().slice(0, 10)));
    await f.tick();
    if (week === 1) {
      f.advance(DAY);
      await f.tick();
    }
  }
  assert.equal(f.deliveries.length, 5);
  const row = f.snapshot()[0][1];
  assert.deepEqual(row.receipts.map(receipt => receipt.jobKey), f.deliveries.slice(2).map(delivery => delivery.idempotencyKey));
  assert.deepEqual(row.awaitingReceipts, [{ jobKey: f.deliveries[1].idempotencyKey, position: 0 }]);
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[0])), false);
  assert.equal(f.onStatus(deliveryEvent(f.deliveries[1], { messageId: messageId(2) })), true);
  assert.deepEqual(f.snapshot()[0][1].receipts.map(receipt => receipt.jobKey),
    f.deliveries.slice(1).map(delivery => delivery.idempotencyKey));
});

test('keeps v1 confirmed receipts and period marks after a rolled-back writer fills the history', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: h =>
    h.deliveries.length === 1 ? { outcome: 'sent', messageId: messageId(1) } : transient() });
  f.destinations.set('ana', noticeDestination({ cadence: 'weekly' }));
  await f.tick();
  f.at('2026-06-08T18:00:00Z');
  f.profiles.get('ana').workouts.push(workout('2026-06-07'));
  await f.tick();
  f.advance(DAY);
  await f.tick();
  const [acknowledged, uncertain] = f.deliveries;
  const stored = JSON.parse(f.raw());
  const [, row] = stored.accounts[0];
  assert.deepEqual(row.awaitingReceipts, [{ jobKey: uncertain.idempotencyKey, position: 1 }]);
  // A v1 writer validates every entry in receipts and keeps optional fields it does not own.
  assert.equal(row.receipts.length, 1);
  assert.deepEqual(row.receipts[0], {
    jobKey: acknowledged.idempotencyKey, status: 'accepted', occurredAt: null,
    messageHash: createHmac('sha256', f.digestKey).update(JSON.stringify([
      'buddy-progress-email-delivery', 'receipt-message', 'ana', acknowledged.idempotencyKey, messageId(1),
    ])).digest('hex'),
  });
  for (const suffix of ['a', 'b', 'c']) {
    row.receipts.push({
      jobKey: suffix.repeat(64), messageHash: suffix.repeat(64), status: 'accepted', occurredAt: null,
    });
  }
  row.attemptedThrough.week = '2026-06-28';
  fs.writeFileSync(f.file, JSON.stringify(stored));
  f.restart();
  assert.equal(f.onStatus(deliveryEvent(uncertain, { messageId: messageId(2) })), false);
  assert.equal(f.onStatus(deliveryEvent(acknowledged)), true);
  const after = f.snapshot()[0][1];
  assert.deepEqual(after.receipts.slice(1), row.receipts.slice(1));
  assert.equal(after.receipts[0].status, 'delivered');
  assert.equal(Object.hasOwn(after, 'awaitingReceipts'), false);
  assert.equal(after.attemptedThrough.week, '2026-06-28');
  await f.tick();
  assert.equal(f.deliveries.length, 2);
});

test('lets a receipt persistence failure surface so the webhook can be retried', async t => {
  const f = fixture(t, { receiptsEnabled: () => true, send: transient });
  f.destinations.set('ana', noticeDestination());
  await f.tick();
  const event = deliveryEvent(f.deliveries[0]);
  const staging = f.file + '.tmp';
  fs.mkdirSync(staging);
  assert.throws(() => f.onStatus(event), { code: 'EISDIR' });
  assert.equal(f.snapshot()[0][1].pending.idempotencyKey, event.jobKey);
  fs.rmdirSync(staging);
  assert.equal(f.onStatus(event), true);
  assert.equal(f.snapshot()[0][1].pending, null);
});
