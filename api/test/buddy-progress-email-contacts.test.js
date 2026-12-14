import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressEmailContacts } from '../coach/buddy/progress-email-contacts.js';

const PATH = '/api/buddy/progress/email';
const EMAIL = 'ana@example.test';
const OTHER = 'outra@example.test';
const HOUR = 3_600_000;
const START = Date.parse('2026-12-06T16:00:00Z');
const WEEKLY = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
const OFF_STATUS = { emailMasked: 'a…@e…', verified: false, cadence: 'off', timeZone: null, includeTotals: false };

function fixture(t, { send, accountAllowed, onPreferenceChange, onOptOut } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-progress-email-contacts-'));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  const file = path.join(dataDir, 'buddy-progress-email-contacts.json');
  const key = randomBytes(32);
  const users = new Map([['ana', { id: 'ana' }], ['bia', { id: 'bia' }]]);
  const emails = new Map([['ana', EMAIL], ['bia', 'bia@example.test']]);
  const deliveries = [];
  const errors = [];
  let at = START;
  let active = true;
  let service;
  const h = {
    file, users, emails, deliveries, errors,
    read: () => fs.readFileSync(file, 'utf8'),
    advance: ms => { at += ms; },
    flag: value => { active = value; },
    restart: () => { service = createBuddyProgressEmailContacts(dependencies); },
    invalidate: uid => service.invalidate(uid),
    remove: uid => service.removeUser(uid),
    canRevoke: (uid = 'ana') => service.canRevoke(uid),
    destination: (uid = 'ana', options) => service.destinationFor(uid, options),
    async call(route = 'GET ' + PATH, { uid = 'ana', body = {}, duringRead } = {}) {
      const req = { uid, body };
      const headers = {};
      const res = { headers, setHeader: (name, value) => { headers[name] = value; } };
      req.duringRead = duringRead ? () => duringRead(h, req) : undefined;
      await service.routes[route](req, res);
      return { status: res.status, body: res.body, headers };
    },
  };
  const dependencies = {
    dataDir, digestKey: key, now: () => at, enabled: () => active, accountAllowed,
    userById: uid => users.get(uid),
    emailFor: uid => emails.get(uid),
    readSession: req => users.get(req.uid),
    readBody: async (req, options) => {
      assert.ok(options.limit <= 1024);
      if (req.duringRead) await req.duringRead();
      return req.body;
    },
    onPreferenceChange: uid => onPreferenceChange?.(h, uid),
    onOptOut: (...args) => onOptOut?.(h, ...args),
    json: (res, status, body) => { res.status = status; res.body = body; },
    sendVerification: async delivery => {
      deliveries.push(delivery);
      return send?.(h, delivery);
    },
    onError: (...args) => errors.push(args),
  };
  h.restart();
  return h;
}

const start = (f, options) => f.call('POST ' + PATH + '/verify/request', options);
const confirm = (f, code, options) => f.call('POST ' + PATH + '/verify/confirm', { ...options, body: { code } });
const put = (f, body = WEEKLY, options) => f.call('PUT ' + PATH, { ...options, body });
const off = (f, options) => f.call('DELETE ' + PATH, options);
const revoke = (f, options) => f.call('DELETE ' + PATH + '/subscription', options);
const lastCode = f => f.deliveries.at(-1).code;

async function holdRequestBody(f, options) {
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const response = start(f, { ...options, duringRead: () => { entered(); return blocked; } });
  await ready;
  return { release, response };
}

test('a newly verified link to the same email gets a distinct durable receipt generation at the same instant', async t => {
  const f = fixture(t);
  assert.equal((await start(f)).status, 202);
  f.advance(60_000);
  assert.equal((await confirm(f, lastCode(f))).status, 200);
  assert.equal((await put(f)).status, 200);
  const first = f.destination();
  f.flag(false);
  assert.equal(f.destination(), null);
  assert.deepEqual(f.destination('ana', { forReceipt: true }), first);
  assert.deepEqual((await revoke(f)).body, { ok: true });
  assert.equal(f.destination('ana', { forReceipt: true }), null);

  f.flag(true);
  assert.equal((await start(f)).status, 202);
  assert.equal((await confirm(f, lastCode(f))).status, 200);
  assert.equal((await put(f)).status, 200);
  const second = f.destination();
  assert.equal(second.email, first.email);
  assert.equal(second.verifiedAt, first.verifiedAt);
  assert.deepEqual(second.since, first.since);
  assert.notEqual(second.receiptGeneration, first.receiptGeneration);
  f.restart();
  assert.deepEqual(f.destination(), second);
});

test('preference updates notify the queue after persisting consent and opt-out', async t => {
  const observed = [];
  const f = fixture(t, { onPreferenceChange(h, uid) { observed.push([uid, h.destination(uid)]); } });
  await start(f);
  await confirm(f, lastCode(f));
  await put(f, { ...WEEKLY, includeTotals: true });
  await put(f, { ...WEEKLY, includeTotals: false });
  await off(f);
  assert.deepEqual(observed.map(([uid, destination]) => [uid, destination?.cadence, !!destination?.totalsConsent]), [
    ['ana', 'weekly', true], ['ana', 'weekly', false], ['ana', undefined, false],
  ]);
});

test('tracks a persisted opt-out only for explicit deactivation of an active preference', async t => {
  const observed = [];
  const f = fixture(t, {
    onOptOut(h, ...args) {
      observed.push({ args, contacts: JSON.parse(h.read()).contacts });
      if (observed.length === 1) throw new Error('metrics failure');
      return Promise.reject(new Error('metrics unavailable'));
    },
  });
  async function verify() {
    f.advance(60_000);
    assert.equal((await start(f)).status, 202);
    assert.equal((await confirm(f, lastCode(f))).status, 200);
  }

  assert.deepEqual((await off(f)).body, OFF_STATUS);
  await verify();
  assert.deepEqual((await off(f)).body, OFF_STATUS);
  assert.deepEqual(observed, [], 'verified address without a summary preference does not count');

  await verify();
  assert.equal((await put(f)).status, 200);
  assert.equal((await put(f, { ...WEEKLY, cadence: 'monthly', includeTotals: false })).status, 200);
  const staging = f.file + '.tmp';
  fs.mkdirSync(staging);
  assert.equal((await put(f, { cadence: 'off' })).status, 503);
  assert.equal(f.destination()?.cadence, 'monthly');
  assert.deepEqual(observed, []);
  fs.rmdirSync(staging);
  assert.deepEqual((await put(f, { cadence: 'off' })).body, OFF_STATUS);
  assert.deepEqual((await put(f, { cadence: 'off' })).body, OFF_STATUS);
  assert.deepEqual(observed, [{ args: ['ana'], contacts: [] }]);

  await verify();
  assert.equal((await put(f)).status, 200);
  assert.deepEqual((await off(f)).body, OFF_STATUS);
  assert.deepEqual((await off(f)).body, OFF_STATUS);
  assert.deepEqual(observed, Array(2).fill({ args: ['ana'], contacts: [] }));

  await verify();
  assert.equal((await put(f)).status, 200);
  f.invalidate('ana');
  f.advance(HOUR);
  await verify();
  assert.equal((await put(f)).status, 200);
  f.remove('ana');
  assert.equal(f.destination(), null);
  assert.equal(observed.length, 2, 'login address changes and account deletion are not opt-outs');
});

test('GET requires owner, sends nothing and defaults to off with no on-disk record', async t => {
  const f = fixture(t);
  assert.equal((await f.call(undefined, { uid: null })).status, 401);
  assert.deepEqual((await f.call()).body, OFF_STATUS);
  assert.deepEqual(f.deliveries, []);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.destination(), null);
  f.flag(false);
  assert.equal((await f.call()).status, 404);
  assert.equal((await start(f)).status, 404);
});

test('the owner can permanently turn off a stored subscription with no transport, pilot access, or login mailbox', async t => {
  const allow = new Set(['ana', 'bia']);
  const optOuts = [];
  const rechecks = [];
  const f = fixture(t, {
    accountAllowed: uid => allow.has(uid),
    onOptOut(h, uid) { optOuts.push([uid, JSON.parse(h.read()).contacts.map(([id]) => id)]); },
    onPreferenceChange(h, uid) { rechecks.push([uid, h.destination(uid)]); },
  });
  for (const uid of allow) {
    assert.equal((await start(f, { uid })).status, 202);
    assert.equal((await confirm(f, lastCode(f), { uid })).status, 200);
    assert.equal(f.canRevoke(uid), true, 'verification alone can be revoked');
    assert.equal((await put(f, WEEKLY, { uid })).status, 200);
  }
  rechecks.length = 0;
  f.flag(false);
  allow.delete('ana');
  f.emails.delete('ana');
  f.restart();
  assert.equal(f.canRevoke(), true);
  assert.equal(f.canRevoke(null), false);
  assert.equal((await off(f)).status, 404);
  assert.equal((await revoke(f, { uid: null })).status, 401);
  assert.equal((await revoke(f, { uid: 'removed' })).status, 401);
  f.users.get('ana').disabled = true;
  assert.equal(f.canRevoke(), false);
  assert.equal((await revoke(f)).status, 401);
  f.users.get('ana').disabled = false;

  for (let i = 0; i < 2; i++) {
    const result = await revoke(f, { body: { uid: 'bia', email: OTHER } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true });
    assert.equal(f.canRevoke(), false);
  }
  assert.equal(f.canRevoke('bia'), true);
  assert.deepEqual(optOuts, [['ana', ['bia']]]);
  assert.deepEqual(rechecks, [['ana', null], ['ana', null]]);

  f.emails.set('ana', EMAIL);
  allow.add('ana');
  f.flag(true);
  f.restart();
  assert.deepEqual((await f.call()).body, OFF_STATUS);
  assert.equal((await put(f)).status, 409);
  assert.equal(f.destination(), null);
  assert.equal(f.destination('bia')?.email, f.emails.get('bia'));
  assert.equal(f.deliveries.length, 2);
});

test('revocation removes an outstanding proof even when it races the sender or a confirmation', async t => {
  let revokeDuringSend = true;
  const f = fixture(t, { async send(h) {
    if (revokeDuringSend) {
      assert.equal(h.canRevoke(), true);
      assert.equal((await revoke(h)).status, 200);
    }
  } });
  const sent = await start(f);
  assert.equal(sent.status, 200);
  assert.equal(Object.hasOwn(sent.body, 'expiresAt'), false);
  assert.equal(f.canRevoke(), false);
  assert.equal((await confirm(f, lastCode(f))).status, 400);
  assert.equal((await start(f)).status, 429, 'revocation preserves the resend budget');

  f.advance(60_000);
  revokeDuringSend = false;
  assert.equal((await start(f)).status, 202);
  const code = lastCode(f);
  let revoked;
  const delivered = await confirm(f, code, { duringRead: h => { revoked = revoke(h); } });
  assert.equal((await revoked).status, 200);
  assert.equal(delivered.status, 400);
  f.restart();
  assert.equal((await confirm(f, code)).status, 400);
  assert.equal(f.destination(), null);

  f.advance(60_000);
  assert.equal((await start(f)).status, 202);
  assert.equal(f.canRevoke(), true);
  f.advance(15 * 60_000);
  assert.equal(f.canRevoke(), false, 'expired challenges need no management control');
  assert.equal((await revoke(f)).status, 200);
  assert.deepEqual(JSON.parse(f.read()).contacts, []);
});

test('durable opt-out stops a resend whose body is still arriving without affecting another account', async t => {
  const f = fixture(t);
  assert.equal((await start(f)).status, 202);
  const oldCode = lastCode(f);
  f.advance(60_000);
  const earlier = await holdRequestBody(f);
  const other = await holdRequestBody(f, { uid: 'bia' });

  assert.equal((await revoke(f)).status, 200);
  assert.equal(f.canRevoke(), false);
  other.release();
  assert.equal((await other.response).status, 202);
  earlier.release();
  const rejected = await earlier.response;
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'buddy-progress-email-verification-required');
  assert.deepEqual(f.deliveries.map(({ uid }) => uid), ['ana', 'bia']);

  f.restart();
  assert.deepEqual((await f.call()).body, OFF_STATUS);
  assert.equal(f.canRevoke('bia'), true);
  assert.equal((await confirm(f, oldCode)).status, 400);
  assert.equal((await start(f)).status, 202);
  assert.equal((await confirm(f, lastCode(f))).body.verified, true);
  assert.equal(f.destination(), null, 'the new verification leaves cadence off');
});

test('an idempotent cancellation invalidates an earlier request without invalidating a newer one', async t => {
  const f = fixture(t);
  const earlier = await holdRequestBody(f);
  assert.equal(f.canRevoke(), false);
  assert.equal((await revoke(f)).status, 200);
  const newer = await holdRequestBody(f);

  earlier.release();
  assert.equal((await earlier.response).status, 409);
  assert.equal(f.deliveries.length, 0);
  newer.release();
  assert.equal((await newer.response).status, 202);
  assert.equal(f.deliveries.length, 1);
});

test('a cancellation whose contact write fails does not invalidate a request waiting for its body', async t => {
  const f = fixture(t);
  assert.equal((await start(f)).status, 202);
  f.advance(60_000);
  const earlier = await holdRequestBody(f);

  fs.mkdirSync(f.file + '.tmp');
  assert.equal((await revoke(f)).status, 503);
  assert.equal(f.canRevoke(), true);
  fs.rmdirSync(f.file + '.tmp');
  earlier.release();
  assert.equal((await earlier.response).status, 202);
  assert.equal(f.deliveries.length, 2);
});

test('all revocation routes separate durable consent failure from a failed queue cleanup', async t => {
  const routes = [
    ['DELETE', off, OFF_STATUS],
    ['PUT off', f => put(f, { cadence: 'off' }), OFF_STATUS],
    ['DELETE subscription', revoke, { ok: true }],
  ];
  for (const [name, cancel, expected] of routes) {
    await t.test(name, async sub => {
      let optOuts = 0;
      let cleanups = 0;
      const f = fixture(sub, { onOptOut() { optOuts++; }, onPreferenceChange(h) {
        if (h.canRevoke()) return;
        assert.equal(h.destination('ana', { forReceipt: true }), null);
        if (++cleanups === 1) throw new Error('queue unavailable');
        return Promise.reject(new Error('queue still unavailable'));
      } });
      assert.equal((await start(f)).status, 202);
      assert.equal((await confirm(f, lastCode(f))).status, 200);
      assert.equal((await put(f)).status, 200);
      const staging = f.file + '.tmp';
      fs.mkdirSync(staging);
      assert.equal((await cancel(f)).status, 503);
      assert.equal(f.destination()?.cadence, 'weekly');
      assert.equal(optOuts, 0);
      assert.deepEqual(f.errors, [['store']]);

      fs.rmdirSync(staging);
      const cancelled = await cancel(f);
      assert.equal(cancelled.status, 200);
      assert.deepEqual(cancelled.body, expected);
      assert.equal(f.canRevoke(), false);
      f.restart();
      assert.deepEqual((await f.call()).body, OFF_STATUS);
      assert.equal((await cancel(f)).status, 200);
      assert.deepEqual(f.errors, [['store'], ['invalidate'], ['invalidate']]);
      assert.equal(cleanups, 2);
      assert.equal(optOuts, 1);
      assert.equal((await confirm(f, lastCode(f))).status, 400);
    });
  }
});

test('requests can only use the normalized current login mailbox', async t => {
  const f = fixture(t);
  f.emails.set('ana', '  ANA@EXAMPLE.TEST  ');
  assert.equal((await start(f, { body: { email: OTHER } })).status, 400);
  assert.equal((await start(f, { duringRead: (_f, req) => { req.uid = 'bia'; } })).status, 401);
  assert.equal((await start(f, { duringRead: h => { h.emails.set('ana', OTHER); } })).status, 409);
  f.emails.set('ana', 'invalid');
  assert.equal((await start(f)).status, 409);
  f.emails.set('ana', '\u0000ana@example.test');
  assert.equal((await start(f)).status, 409);
  assert.deepEqual(f.deliveries, []);
  f.emails.set('ana', '  ANA@EXAMPLE.TEST  ');
  assert.equal((await start(f)).status, 202);
  assert.deepEqual(f.deliveries.map(({ email }) => email), [EMAIL]);
});

test('persists code digest and limits before calling sender and omits plaintext from status', async t => {
  const f = fixture(t, {
    send(h, delivery) {
      assert.match(delivery.code, /^[A-Za-z0-9_-]{22}$/);
      assert.match(delivery.idempotencyKey, /^[a-f0-9]{64}$/);
      const proof = JSON.parse(h.read()).contacts[0][1].pending;
      assert.equal(proof.expiresAt, START + 15 * 60_000);
      assert.match(proof.digest, /^[a-f0-9]{64}$/);
      assert.equal(proof.attempts, 0);
      assert.equal(h.read().includes(delivery.code), false);
      assert.equal(h.read().includes(EMAIL), false);
      assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
    },
  });
  const result = await start(f);
  assert.equal(result.status, 202);
  const { verificationId } = result.body;
  assert.match(verificationId, /^[a-f0-9]{64}$/);
  assert.ok(!f.read().includes(verificationId));
  assert.deepEqual(result.body, { ...OFF_STATUS, expiresAt: START + 15 * 60_000, verificationId });
  f.restart();
  assert.deepEqual((await f.call()).body, result.body);
  f.emails.set('bia', EMAIL);
  assert.deepEqual((await f.call(undefined, { uid: 'bia' })).body, OFF_STATUS);
  f.emails.set('ana', OTHER);
  assert.equal(Object.hasOwn((await f.call()).body, 'expiresAt'), false);
  f.emails.set('ana', EMAIL);
  f.advance(15 * 60_000);
  assert.deepEqual((await f.call()).body, OFF_STATUS);
});

test('proof is one-time across restarts and cadence requires a separate explicit opt-in', async t => {
  const f = fixture(t);
  assert.equal((await put(f)).status, 409);
  const { body: { verificationId } } = await start(f);
  const code = lastCode(f);
  f.restart();
  assert.equal((await confirm(f, code, { uid: 'bia' })).status, 400);
  assert.equal((await confirm(f, '12345678')).status, 400);
  const proof = await confirm(f, code);
  assert.deepEqual(proof.body, { ...OFF_STATUS, verified: true, verificationId });
  assert.equal(f.destination(), null);
  f.restart();
  assert.equal((await confirm(f, code)).status, 400);
  assert.deepEqual((await f.call()).body, proof.body);
  assert.equal((await start(f)).status, 200);
  assert.equal(f.deliveries.length, 1);
  assert.equal((await put(f, { ...WEEKLY, timeZone: 'Fake/Invalid' })).status, 400);
  assert.equal((await put(f, { ...WEEKLY, email: OTHER })).status, 400);

  assert.equal((await put(f)).status, 200);
  const { receiptGeneration } = f.destination();
  assert.match(receiptGeneration, /^[a-f0-9]{64}$/);
  assert.notEqual(receiptGeneration, verificationId);
  assert.deepEqual(f.destination(), { email: EMAIL, ...WEEKLY, since: { week: START, month: null },
    verifiedAt: START, receiptGeneration });
  f.advance(6_000);
  assert.equal((await put(f, { ...WEEKLY, cadence: 'both' })).status, 200);
  f.restart();
  assert.deepEqual(f.destination(), { email: EMAIL, ...WEEKLY, cadence: 'both', since: { week: START, month: START + 6_000 },
    verifiedAt: START, receiptGeneration });
});

test('the verification marker changes on resend and on a new address with the same mask', async t => {
  const f = fixture(t);
  const { body: first } = await start(f);
  const oldCode = lastCode(f);
  f.advance(60_000);
  const { body: second } = await start(f);
  assert.notEqual(second.verificationId, first.verificationId);
  assert.equal((await confirm(f, oldCode)).status, 400);
  assert.equal((await confirm(f, lastCode(f))).body.verificationId, second.verificationId);

  f.emails.set('ana', 'amanda@example.test');
  assert.deepEqual((await f.call()).body, OFF_STATUS);
  f.advance(60_000);
  const { body: third } = await start(f);
  assert.equal(third.emailMasked, first.emailMasked);
  assert.notEqual(third.verificationId, second.verificationId);
  assert.equal((await confirm(f, lastCode(f))).body.verificationId, third.verificationId);
});

test('counts require explicit consent on a verified active channel and keep v1 preferences private', async t => {
  const f = fixture(t);
  for (const includeTotals of [null, 'true', 1, []]) {
    const result = await put(f, { ...WEEKLY, includeTotals });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'buddy-progress-email-preference-invalid');
  }
  assert.equal((await put(f, { cadence: 'off', includeTotals: true })).status, 400);
  assert.equal((await put(f, { ...WEEKLY, totalsConsent: 'caller-token' })).status, 400);
  assert.equal((await put(f, { ...WEEKLY, includeTotals: true })).status, 409);
  await start(f);
  const verified = await confirm(f, lastCode(f));
  assert.equal(verified.body.verified, true);
  assert.equal(verified.body.includeTotals, false);

  // The original v1 configuration allowed periodic mail without any totals permission.
  assert.equal((await put(f)).body.includeTotals, false);
  const legacy = JSON.parse(f.read());
  assert.equal(legacy.version, 1);
  assert.deepEqual(legacy.contacts[0][1].preference, { ...WEEKLY, since: { week: START, month: null } });
  f.restart();
  assert.equal((await f.call()).body.includeTotals, false);
  assert.equal(Object.hasOwn(f.destination(), 'totalsConsent'), false);

  const accepted = await put(f, { ...WEEKLY, includeTotals: true });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.includeTotals, true);
  assert.equal(Object.hasOwn(accepted.body, 'totalsConsent'), false);
  const first = f.destination().totalsConsent;
  assert.match(first, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(Buffer.from(first, 'base64url').length, 16);
  assert.equal(JSON.parse(f.read()).contacts[0][1].preference.totalsConsent, first);
  f.restart();
  const read = (await f.call()).body;
  assert.equal(read.includeTotals, true);
  assert.equal(Object.hasOwn(read, 'totalsConsent'), false);
  assert.equal((await put(f, { ...WEEKLY, cadence: 'both', timeZone: 'Etc/UTC' })).body.includeTotals, true);
  assert.equal((await put(f, { ...WEEKLY, includeTotals: true })).body.includeTotals, true);
  assert.equal(f.destination().totalsConsent, first);

  const withdrawn = await put(f, { ...WEEKLY, includeTotals: false });
  assert.equal(withdrawn.body.includeTotals, false);
  assert.equal(withdrawn.body.cadence, 'weekly');
  assert.equal(Object.hasOwn(f.destination(), 'totalsConsent'), false);
  assert.equal(f.read().includes(first), false);
  assert.equal((await put(f)).body.includeTotals, false);
  assert.equal((await put(f, { ...WEEKLY, includeTotals: true })).body.includeTotals, true);
  const renewed = f.destination().totalsConsent;
  assert.notEqual(renewed, first);
  assert.deepEqual((await put(f, { cadence: 'off', includeTotals: false })).body, OFF_STATUS);
  assert.equal(f.destination(), null);
  assert.equal(f.read().includes(renewed), false);
});

test('a malformed stored totals token cannot authorize detailed email', async t => {
  const f = fixture(t);
  await start(f);
  await confirm(f, lastCode(f));
  await put(f, { ...WEEKLY, includeTotals: true });
  const snapshot = JSON.parse(f.read());
  snapshot.contacts[0][1].preference.totalsConsent = 'a'.repeat(22);
  fs.writeFileSync(f.file, JSON.stringify(snapshot));
  f.restart();
  assert.equal(f.destination(), null);
  assert.equal((await f.call()).status, 503);
});

test('restricting the pilot withdraws previously consented destinations and rechecks the gate before sending proof', async t => {
  const allowed = new Set(['ana', 'bia']);
  const f = fixture(t, { accountAllowed: uid => allowed.has(uid) });
  for (const uid of allowed) {
    assert.equal((await start(f, { uid })).status, 202);
    assert.equal((await confirm(f, lastCode(f), { uid })).status, 200);
    assert.equal((await put(f, WEEKLY, { uid })).status, 200);
    assert.equal(f.destination(uid)?.email, f.emails.get(uid));
  }
  allowed.delete('bia');
  f.restart();
  assert.equal(f.destination('bia'), null);
  assert.equal((await f.call(undefined, { uid: 'bia' })).status, 404);
  assert.equal(f.destination('ana')?.email, EMAIL);

  await off(f);
  f.advance(60_000);
  const refused = await start(f, { duringRead: () => { allowed.delete('ana'); } });
  assert.equal(refused.status, 404);
  assert.equal(f.destination('ana'), null);
  assert.equal(f.deliveries.length, 2);
});

test('rejects expired and superseded codes', async t => {
  const f = fixture(t);
  await start(f);
  const original = lastCode(f);
  f.advance(60_000);
  await start(f);
  const replacement = lastCode(f);
  assert.notEqual(replacement, original);
  assert.equal((await confirm(f, original)).status, 400);
  f.advance(15 * 60_000);
  assert.equal((await confirm(f, replacement)).status, 400);
  assert.equal(f.destination(), null);
});

test('repeated wrong guesses terminate the challenge across restarts', async t => {
  const f = fixture(t);
  await start(f);
  const code = lastCode(f);
  const wrong = randomBytes(16).toString('base64url');
  for (let attempt = 0; attempt < 5; attempt++) {
    const answer = await confirm(f, wrong);
    assert.equal(answer.status, 400);
    f.restart();
  }
  assert.equal((await confirm(f, code)).status, 400);
  assert.equal((await f.call()).body.verified, false);
});

test('cooldown and rolling quota survive restarts, account and address transitions', async t => {
  const f = fixture(t);
  await start(f);
  f.restart();
  const cooldown = await start(f);
  assert.equal(cooldown.status, 429);
  assert.equal(cooldown.headers['Retry-After'], 60);
  f.emails.set('ana', OTHER);
  assert.equal((await start(f)).status, 429, 'same account using another inbox');
  f.emails.set('bia', EMAIL);
  assert.equal((await start(f, { uid: 'bia' })).status, 429, 'same inbox from another account');
  for (let i = 0; i < 3; i++) {
    f.advance(60_000);
    assert.equal((await start(f)).status, 202);
  }
  f.advance(60_000);
  assert.equal((await start(f)).status, 429);
  assert.equal(f.deliveries.length, 4);
  f.advance(HOUR);
  assert.equal((await start(f)).status, 202);
});

test('opt-out, disablement, and changed login mailbox invalidate the effective destination', async t => {
  const f = fixture(t);
  await start(f);
  await confirm(f, lastCode(f));
  await put(f);
  f.users.get('ana').disabled = true;
  assert.equal(f.destination(), null);
  assert.equal((await put(f)).status, 401);
  f.users.get('ana').disabled = false;

  f.emails.set('ana', OTHER);
  assert.equal(f.destination(), null);
  assert.equal((await put(f)).status, 409);
  f.invalidate('ana'); // Login address mutation calls this in the server integration.
  f.emails.set('ana', EMAIL);
  f.restart();
  assert.equal(f.destination(), null);
  assert.equal((await put(f)).status, 409);

  f.advance(60_000);
  await start(f);
  const code = lastCode(f);
  assert.deepEqual((await put(f, { cadence: 'off' })).body, OFF_STATUS);
  assert.equal((await confirm(f, code)).status, 400);
  f.advance(60_000);
  await start(f);
  await confirm(f, lastCode(f));
  await put(f);
  assert.equal(f.destination()?.email, EMAIL);
  assert.deepEqual((await off(f)).body, OFF_STATUS);
  assert.equal(f.destination(), null);
});

test('removeUser cancels pending proof and removes the account record but keeps the limited inbox throttle', async t => {
  const f = fixture(t);
  await start(f);
  const code = lastCode(f);
  f.users.delete('ana');
  f.remove('ana');
  f.restart();
  assert.equal(f.read().includes('ana'), false);
  assert.equal((await confirm(f, code)).status, 401);
  f.emails.set('bia', EMAIL);
  assert.equal((await start(f, { uid: 'bia' })).status, 429);
  f.advance(60_000);
  assert.equal((await start(f, { uid: 'bia' })).status, 202);
  assert.equal((await confirm(f, code, { uid: 'bia' })).status, 400);
});

test('failed send preserves the pending proof and cooldown after restart without unsolicited retry', async t => {
  const f = fixture(t, { send: (_h, delivery) => { throw new Error(`${delivery.email} · ${delivery.code}`); } });
  assert.equal((await start(f)).status, 503);
  assert.deepEqual(f.errors, [['send']]);
  f.restart();
  assert.equal((await start(f)).status, 429);
  assert.equal(f.deliveries.length, 1);
  const { verificationId, ...pending } = (await f.call()).body;
  assert.match(verificationId, /^[a-f0-9]{64}$/);
  assert.deepEqual(pending, { ...OFF_STATUS, expiresAt: START + 15 * 60_000 });
  assert.equal((await off(f)).status, 200);
  f.restart();
  assert.deepEqual((await f.call()).body, OFF_STATUS);
  assert.equal((await confirm(f, lastCode(f))).status, 400);
});

test('an opt-out racing with the sender leaves no valid challenge', async t => {
  const f = fixture(t, { send: h => off(h) });
  assert.equal((await start(f)).status, 200);
  assert.equal(f.deliveries.length, 1);
  assert.equal((await confirm(f, lastCode(f))).status, 400);
  assert.equal(f.destination(), null);
});

test('corrupted persistence fails closed and does not reset the throttle or the proof', async t => {
  const f = fixture(t);
  await start(f);
  fs.writeFileSync(f.file, '{');
  f.restart();
  assert.equal((await f.call()).status, 503);
  assert.equal((await start(f)).status, 503);
  assert.equal(f.destination(), null);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.read(), '{');
});
