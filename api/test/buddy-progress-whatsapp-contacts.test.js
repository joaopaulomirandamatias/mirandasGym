import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressWhatsAppContacts } from '../coach/buddy/progress-whatsapp-contacts.js';

const MINUTE = 60_000;
const PHONE = '+15550100001';
const OTHER_PHONE = '+15550100002';
const BUSINESS = '+15550100003';
const SENDER = 'a'.repeat(64);
const ZONE = 'America/Sao_Paulo';
const BASE = '/api/buddy/progress/whatsapp';
const REQUEST = BASE + '/verify/request';
const SUBSCRIPTION = BASE + '/subscription';
const OFF = { cadence: 'off', timeZone: null, verified: false, phoneMasked: null, verificationPending: false };
const VERIFIED = { ...OFF, verified: true, phoneMasked: '•••• 0001' };
const PENDING = { ...OFF, verificationPending: true };
const REVERIFY = { ...OFF, reverificationRequired: true };

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-progress-wa-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let at = Date.UTC(2026, 11, 12, 15);
  const users = new Map(['ana', 'bia', 'caio'].map(id => [id, { id }]));
  const allowed = new Set(users.keys());
  const issues = [];
  const options = {
    dataDir, businessNumber: BUSINESS, senderIdentity: SENDER, digestKey: 'whatsapp-contact-fixture-not-a-production-key',
    json: (response, status, body) => Object.assign(response, { status, body }),
    readBody: async request => request.beforeBody ? request.beforeBody(request) : request.body,
    readSession: request => users.get(request.uid),
    userById: uid => users.get(uid),
    enabled: uid => allowed.has(uid),
    now: () => at,
    onError: label => issues.push(label),
  };
  let api = createBuddyProgressWhatsAppContacts(options);
  const reload = overrides => (api = createBuddyProgressWhatsAppContacts({ ...options, ...overrides }));
  async function call(method, route = BASE, uid = 'ana', body, beforeBody) {
    const headers = new Map();
    const res = { setHeader: (name, value) => headers.set(name, value) };
    await api.routes[method + ' ' + route]({ uid, body, beforeBody }, res);
    return { status: res.status, body: res.body, headers };
  }
  const request = (uid = 'ana', phone = PHONE) => call('POST', REQUEST, uid, { phone });
  const codeOf = result => {
    assert.equal(result.status, 202);
    const url = new URL(result.body.challenge.url);
    assert.equal(url.origin, 'https://wa.me');
    assert.equal(url.pathname, '/' + BUSINESS.slice(1));
    assert.deepEqual([...url.searchParams.keys()], ['text']);
    const match = /^BUDBOOST ([A-Za-z0-9_-]{22})$/.exec(url.searchParams.get('text'));
    assert.ok(match);
    return match[1];
  };
  const verify = (from, code) => api.acceptVerification({ from, code });
  const save = (cadence, uid = 'ana', timeZone = ZONE) => call('PUT', BASE, uid, { cadence, timeZone });
  const destination = (uid, opts) => api.destinationFor(uid, opts);
  const optOut = (phone, options) => api.optOut(phone, options);
  return {
    call, request, codeOf, verify, save, destination, optOut, reload,
    remove: uid => api.removeUser(uid), get: uid => call('GET', BASE, uid), reset: uid => call('DELETE', BASE, uid),
    canRevoke: uid => api.canRevoke(uid), revoke: uid => call('DELETE', SUBSCRIPTION, uid),
    users, allowed, issues, now: options.now, advance: elapsed => { at += elapsed; },
    file: path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'),
  };
}

test('verification uses the authenticated WhatsApp sender and consent is a separate action', async t => {
  const h = setup(t);
  assert.deepEqual((await h.get()).body, OFF);
  assert.equal((await h.save('weekly')).status, 409);
  const pending = await h.request();
  const code = h.codeOf(pending);
  assert.equal(pending.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(pending.body, { ...PENDING, challenge: { ...pending.body.challenge, expiresAt: h.now() + 15 * MINUTE } });
  assert.equal(h.verify(OTHER_PHONE, code), false);
  assert.equal(h.verify(PHONE, 'bad'), false);
  assert.deepEqual((await h.get()).body, PENDING);
  assert.deepEqual((await h.get('bia')).body, OFF);
  assert.equal(h.destination('ana'), null);
  const pendingStore = fs.readFileSync(h.file, 'utf8');
  assert.ok(!pendingStore.includes(PHONE));
  assert.ok(!pendingStore.includes(code));

  assert.equal(h.verify(PHONE, code), true);
  assert.equal(h.verify(PHONE, code), false);
  assert.deepEqual((await h.get()).body, VERIFIED);
  assert.equal(h.destination('ana'), null);
  assert.equal((await h.request('ana', OTHER_PHONE)).body.code, 'buddy-progress-whatsapp-already-verified');

  const week = h.now();
  assert.deepEqual((await h.save('weekly')).body, { ...VERIFIED, cadence: 'weekly', timeZone: ZONE });
  const { receiptGeneration } = h.destination('ana');
  assert.match(receiptGeneration, /^[a-f0-9]{64}$/);
  assert.deepEqual(h.destination('ana'), { to: PHONE, cadence: 'weekly', timeZone: ZONE, since: { week, month: null }, receiptGeneration });
  assert.equal(h.destination('bia'), null);
  h.advance(MINUTE);
  const month = h.now();
  assert.equal((await h.save('both')).status, 200);
  assert.deepEqual(h.destination('ana').since, { week, month });
  h.advance(MINUTE);
  assert.equal((await h.save('monthly', 'ana', 'UTC')).status, 200);
  assert.deepEqual(h.destination('ana'), { to: PHONE, cadence: 'monthly', timeZone: 'UTC', since: { week: null, month }, receiptGeneration });
  assert.equal((await h.save('both')).status, 200);
  assert.deepEqual(h.destination('ana').since, { week: h.now(), month });

  const stored = fs.readFileSync(h.file, 'utf8');
  assert.ok(!stored.includes(PHONE));
  assert.ok(!stored.includes(code));
  assert.ok(!stored.includes(receiptGeneration));
  assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  h.reload();
  assert.equal(h.destination('ana').to, PHONE);
  assert.equal(h.destination('ana').receiptGeneration, receiptGeneration);
  const copy = h.destination('ana');
  copy.since.week = 0;
  assert.equal(h.destination('ana').since.week, h.now());
  assert.deepEqual((await h.call('PUT', BASE, 'ana', { cadence: 'off' })).body, OFF);
  assert.equal(h.destination('ana'), null);
  assert.equal(h.verify(PHONE, code), false);
});

test('reconfirming the same number at the same instant creates distinct receipt evidence', async t => {
  const h = setup(t);
  const first = h.codeOf(await h.request());
  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, first), true);
  assert.equal((await h.save('weekly')).status, 200);
  const { receiptGeneration, ...destination } = h.destination('ana');
  assert.equal(h.optOut(PHONE), true);
  assert.equal(h.destination('ana', { forReceipt: true }), null);

  const second = h.codeOf(await h.request());
  assert.notEqual(second, first);
  assert.equal(h.verify(PHONE, second), true);
  assert.equal((await h.save('weekly')).status, 200);
  const current = h.destination('ana');
  assert.notEqual(current.receiptGeneration, receiptGeneration);
  assert.deepEqual(current, { ...destination, receiptGeneration: current.receiptGeneration });
  h.reload();
  assert.deepEqual(h.destination('ana'), current);
});

test('revocation is offered for a valid pending or verified link across pilot changes', async t => {
  const h = setup(t);
  assert.equal(h.canRevoke('ana'), false);
  assert.equal(h.canRevoke(undefined), false);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal(h.canRevoke('ana'), true);
  const pending = h.codeOf(await h.request('bia', OTHER_PHONE));
  h.allowed.clear();
  assert.equal(h.canRevoke('ana'), true);
  assert.equal(h.canRevoke('bia'), true);
  h.advance(15 * MINUTE);
  assert.equal(h.canRevoke('bia'), false);
  h.allowed.add('bia');
  assert.equal(h.verify(OTHER_PHONE, pending), false);
  h.users.get('ana').disabled = true;
  assert.equal(h.canRevoke('ana'), false);
  assert.equal((await h.revoke('ana')).status, 401);
});

test('a pending code cannot verify another official number or become valid again after switching back', async t => {
  const h = setup(t);
  const old = h.codeOf(await h.request());
  h.reload({ senderIdentity: 'b'.repeat(64) });
  assert.deepEqual((await h.get()).body, REVERIFY);
  assert.equal(h.verify(PHONE, old), false);
  h.reload();
  assert.deepEqual((await h.get()).body, REVERIFY);
  assert.equal(h.verify(PHONE, old), false);
  assert.equal(h.canRevoke('ana'), true);
  assert.equal((await h.request()).status, 429);
  h.advance(MINUTE);
  const fresh = h.codeOf(await h.request());
  assert.equal(h.verify(PHONE, old), false);
  assert.equal(h.verify(PHONE, fresh), true);
  assert.deepEqual((await h.get()).body, VERIFIED);
  assert.equal(h.destination('ana'), null);
});

test('a legacy contact can revoke or reverify, but cannot send based on a link without sender proof', async t => {
  const h = setup(t);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  await h.save('weekly');
  const legacy = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  delete legacy.sender;
  delete legacy.contacts[0][1].senderGeneration;
  fs.writeFileSync(h.file, JSON.stringify(legacy));
  h.reload();
  assert.deepEqual((await h.get()).body, REVERIFY);
  assert.equal(h.destination('ana'), null);
  assert.equal(h.destination('ana', { forReceipt: true }).to, PHONE);
  assert.equal((await h.save('weekly')).status, 409);
  assert.equal(h.canRevoke('ana'), true);
  assert.deepEqual((await h.revoke('ana')).body, { ok: true });
  assert.deepEqual((await h.get()).body, OFF);
});

test('a fresh proof may replace a stale link while preserving unique current number ownership', async t => {
  const h = setup(t);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  await h.save('weekly');
  h.reload({ senderIdentity: 'b'.repeat(64) });
  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request('bia'))), true);
  assert.deepEqual((await h.get('ana')).body, OFF);
  assert.deepEqual((await h.get('bia')).body, VERIFIED);
  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request('caio'))), false);
  assert.deepEqual((await h.get('bia')).body, VERIFIED);
  assert.deepEqual((await h.get('caio')).body, OFF);
});

test('revocation cancels only the authenticated subscription and is idempotent while paused', async t => {
  const h = setup(t);
  const optOuts = [];
  h.reload({ onOptOut: uid => optOuts.push(uid) });
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal((await h.save('weekly')).status, 200);
  const pending = h.codeOf(await h.request('bia', OTHER_PHONE));
  h.allowed.clear();

  assert.equal((await h.revoke(null)).status, 401);
  assert.equal((await h.reset('ana')).status, 404);
  const revoked = await h.call('DELETE', SUBSCRIPTION, 'ana', { uid: 'bia' }, () => {
    assert.fail('Subscription revocation must not read the body');
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body, { ok: true });
  assert.equal(revoked.headers.get('Cache-Control'), 'no-store');
  assert.equal(h.canRevoke('ana'), false);
  assert.equal(h.canRevoke('bia'), true);
  assert.deepEqual((await h.revoke('ana')).body, { ok: true });
  assert.deepEqual(optOuts, ['ana']);
  assert.deepEqual((await h.revoke('bia')).body, { ok: true });
  assert.equal(h.canRevoke('bia'), false);
  assert.deepEqual(optOuts, ['ana']);

  h.allowed.add('ana');
  h.allowed.add('bia');
  assert.equal(h.destination('ana'), null);
  assert.equal(h.verify(OTHER_PHONE, pending), false);
});

test('invalid, disabled, deleted and changed sessions cannot start or update another account', async t => {
  const h = setup(t);
  assert.equal((await h.get('guest')).status, 401);
  assert.equal((await h.call('DELETE', BASE, 'guest')).status, 401);
  for (const body of [{}, { phone: PHONE, userId: 'bia' }, { phone: '5550100001' }, { phone: BUSINESS }]) {
    assert.equal((await h.call('POST', REQUEST, 'ana', body)).body.code, 'buddy-progress-whatsapp-request-invalid');
  }
  for (const body of [{ cadence: 'off', timeZone: 'UTC' }, { cadence: 'daily', timeZone: ZONE },
    { cadence: 'weekly', timeZone: '+03:00' }, { cadence: 'weekly', timeZone: 'Custom/Bad' },
    { cadence: 'weekly', timeZone: ZONE, phone: PHONE }]) {
    assert.equal((await h.call('PUT', BASE, 'ana', body)).body.code, 'buddy-progress-whatsapp-preference-invalid');
  }
  const switched = await h.call('POST', REQUEST, 'ana', undefined, req => {
    req.uid = 'bia';
    return { phone: PHONE };
  });
  assert.equal(switched.status, 401);
  assert.equal(fs.existsSync(h.file), false);
  const code = h.codeOf(await h.request());
  h.allowed.delete('ana');
  assert.equal((await h.get()).status, 404);
  assert.equal(h.verify(PHONE, code), false);
  h.allowed.add('ana');
  h.users.get('ana').disabled = true;
  assert.equal((await h.get()).status, 401);
  assert.equal(h.verify(PHONE, code), false);
  h.users.delete('ana');
  h.remove('ana');
  h.reload();
  assert.equal(h.verify(PHONE, code), false);
  assert.equal(h.destination('ana'), null);
  const persisted = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.deepEqual(persisted.contacts, []);
  assert.equal(persisted.rates.filter(([key]) => key === 'account:ana').length, 0);
  assert.equal(persisted.rates.filter(([key]) => key.startsWith('number:')).length, 1);
});

test('challenge expiry, replacement, deletion and SAIR invalidate pending proofs', async t => {
  const h = setup(t);
  const expired = h.codeOf(await h.request());
  h.reload();
  h.advance(15 * MINUTE);
  assert.equal(h.verify(PHONE, expired), false);
  assert.deepEqual((await h.get()).body, OFF);
  const original = h.codeOf(await h.request());
  h.advance(MINUTE);
  const replacement = h.codeOf(await h.request('ana', OTHER_PHONE));
  assert.equal(h.verify(PHONE, original), false);
  assert.equal(h.verify(OTHER_PHONE, expired), false);
  assert.deepEqual((await h.reset()).body, OFF);
  assert.equal(h.verify(OTHER_PHONE, replacement), false);
  h.advance(MINUTE);
  const first = h.codeOf(await h.request('ana'));
  h.advance(MINUTE);
  const second = h.codeOf(await h.request('bia'));
  assert.equal(h.optOut(PHONE), true);
  assert.equal(h.optOut(PHONE), false);
  assert.equal(h.verify(PHONE, first), false);
  assert.equal(h.verify(PHONE, second), false);
  assert.deepEqual((await h.get('ana')).body, OFF);
  assert.deepEqual((await h.get('bia')).body, OFF);
});

test('cancellation wins over a verification request whose body is still arriving', async t => {
  for (const mode of ['revoke', 'SAIR', 'revoke before a first request']) {
    await t.test(mode, async sub => {
      const h = setup(sub);
      const first = mode === 'revoke before a first request' ? null : h.codeOf(await h.request());
      h.advance(MINUTE);
      let resume;
      const blocked = h.call('POST', REQUEST, 'ana', undefined, () => new Promise(resolve => {
        resume = () => resolve({ phone: PHONE });
      }));
      assert.equal(typeof resume, 'function');
      if (mode === 'SAIR') assert.equal(h.optOut(PHONE), true);
      else assert.equal((await h.revoke('ana')).status, 200);
      assert.equal(h.canRevoke('ana'), false);

      const otherCode = h.codeOf(await h.request('bia', OTHER_PHONE));
      resume();
      const stopped = await blocked;
      assert.equal(stopped.status, 409);
      assert.equal(stopped.body.code, 'buddy-progress-whatsapp-verification-required');
      assert.equal(h.canRevoke('ana'), false);
      if (first) assert.equal(h.verify(PHONE, first), false);
      h.reload();
      assert.deepEqual((await h.get()).body, OFF);
      assert.equal(h.verify(OTHER_PHONE, otherCode), true);

      const fresh = h.codeOf(await h.request());
      assert.equal(h.verify(PHONE, fresh), true);
      assert.deepEqual((await h.get()).body, VERIFIED);
    });
  }
});

test('another account receives the same challenge response without moving an existing number', async t => {
  const h = setup(t);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal((await h.save('both')).status, 200);
  h.advance(MINUTE);
  const duplicate = await h.request('bia');
  const code = h.codeOf(duplicate);
  assert.deepEqual(duplicate.body, { ...PENDING, challenge: duplicate.body.challenge });
  assert.equal(h.verify(PHONE, code), false);
  assert.deepEqual((await h.get('bia')).body, OFF);
  assert.equal(h.destination('ana').to, PHONE);
  assert.equal((await h.save('weekly', 'bia')).status, 409);

  h.allowed.delete('ana');
  assert.equal(h.destination('ana'), null);
  assert.equal(h.optOut(PHONE), true);
  h.allowed.add('ana');
  assert.deepEqual((await h.get('ana')).body, OFF);
  assert.equal(h.verify(PHONE, code), false);
  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request('bia'))), true);
  assert.equal((await h.save('weekly', 'bia')).status, 200);
  assert.equal(h.destination('ana'), null);
  assert.equal(h.destination('bia').to, PHONE);
});

test('verification issuance is rate-limited durably by account and number', async t => {
  const h = setup(t);
  h.codeOf(await h.request());
  const accountLimited = await h.request('ana', OTHER_PHONE);
  const numberLimited = await h.request('bia');
  for (const limited of [accountLimited, numberLimited]) {
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, { code: 'rate-limited' });
    assert.equal(limited.headers.get('Retry-After'), 60);
  }
  for (let n = 1; n < 4; n++) {
    h.advance(MINUTE);
    h.codeOf(await h.request());
  }
  h.reload();
  h.advance(MINUTE);
  assert.equal((await h.request()).headers.get('Retry-After'), 56 * 60);
  assert.equal((await h.request('bia')).status, 429);
  h.advance(56 * MINUTE);
  h.codeOf(await h.request());
});

test('tampered ciphertext and unreadable stores fail closed using bounded errors', async t => {
  const h = setup(t);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  await h.save('weekly');
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  const secret = '+15550999999';
  data.contacts[0][1].phone.value = '0'.repeat(data.contacts[0][1].phone.value.length);
  data.contacts[0][1].secret = secret;
  fs.writeFileSync(h.file, JSON.stringify(data));
  h.reload();
  assert.equal(h.destination('ana'), null);
  assert.deepEqual((await h.get()).body, { code: 'buddy-progress-whatsapp-unavailable' });
  assert.equal((await h.save('monthly')).status, 503);
  assert.equal(h.canRevoke('ana'), true);
  assert.deepEqual((await h.revoke('ana')).body, { ok: true });
  assert.equal(h.canRevoke('ana'), false);
  fs.writeFileSync(h.file, '{broken store with a sensitive detail}');
  h.reload();
  const result = await h.get();
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { code: 'buddy-progress-whatsapp-unavailable' });
  assert.equal(h.canRevoke('ana'), false);
  const revoke = await h.revoke('ana');
  assert.equal(revoke.status, 503);
  assert.deepEqual(revoke.body, result.body);
  assert.throws(() => h.optOut(PHONE), { message: 'Buddy WhatsApp contact persistence unavailable' });
  assert.throws(() => h.verify(PHONE, 'A'.repeat(22)), { message: 'Buddy WhatsApp contact persistence unavailable' });
  assert.ok(h.issues.every(issue => issue === 'store'));
});

test('authentic delayed SAIR revokes its own generation and cannot revoke a new one', async t => {
  const h = setup(t);
  h.advance(525);
  const first = h.codeOf(await h.request());
  const signedSecond = Math.floor(h.now() / 1000) * 1000;
  assert.equal(h.optOut(PHONE, { at: signedSecond }), true);
  assert.equal(h.verify(PHONE, first), false);

  h.advance(MINUTE);
  const next = h.codeOf(await h.request());
  assert.equal(h.optOut(PHONE, { at: signedSecond }), false);
  assert.equal(h.verify(PHONE, next), true);
  assert.equal((await h.save('both')).status, 200);
  h.reload();
  assert.equal(h.optOut(PHONE, { at: signedSecond }), false);
  assert.equal(h.destination('ana').to, PHONE);
  assert.equal(h.optOut(PHONE, { at: h.now() }), true);
  assert.equal(h.destination('ana'), null);
});

test('a delayed SAIR revokes the same verified number after preference edits', async t => {
  for (const legacy of [false, true]) {
    const h = setup(t);
    assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
    await h.save('weekly');
    h.advance(MINUTE);
    const signedAt = h.now();
    h.advance(MINUTE);
    await h.save('monthly', 'ana', 'UTC');
    if (legacy) {
      const stored = JSON.parse(fs.readFileSync(h.file, 'utf8'));
      stored.contacts[0][1].authorizedAt = h.now();
      fs.writeFileSync(h.file, JSON.stringify(stored));
    }
    h.reload();
    assert.equal(h.destination('ana').cadence, 'monthly');
    assert.equal(h.optOut(PHONE, { at: signedAt }), true);
    assert.equal(h.destination('ana'), null);
    assert.deepEqual((await h.get()).body, OFF);
  }
});

test('invalidation sees committed preferences, and its failure never rolls back consent', async t => {
  const h = setup(t);
  const observed = [];
  h.reload({
    onChange(uid) {
      observed.push([uid, h.destination(uid)?.cadence ?? null]);
      if (observed.length === 1) throw new Error('private error from queue');
      if (observed.length === 2) return Promise.reject(new Error('private rejected promise from queue'));
    },
  });
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.deepEqual(observed, []);
  assert.equal((await h.save('weekly')).status, 200);
  assert.equal((await h.save('weekly')).status, 200);
  assert.equal((await h.save('monthly')).status, 200);
  assert.equal(h.destination('ana').cadence, 'monthly');
  assert.equal(h.optOut(PHONE), true);
  assert.deepEqual(observed, [['ana', 'weekly'], ['ana', 'monthly'], ['ana', null]]);
  assert.deepEqual(h.issues, ['invalidate', 'invalidate']);
  assert.equal(h.destination('ana'), null);
});

test('observes off, unlink and an effective SAIR only after removing an active preference', async t => {
  const h = setup(t);
  const observations = [];
  const onOptOut = uid => {
    const stored = new Map(JSON.parse(fs.readFileSync(h.file, 'utf8')).contacts);
    observations.push({ uid, present: stored.has(uid) });
    if (observations.length === 1) throw new Error('private observation failure');
    if (observations.length === 2) return Promise.reject(new Error('private observation rejection'));
  };
  h.reload({ onOptOut });

  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal((await h.save('weekly')).status, 200);
  assert.deepEqual((await h.save('off', 'ana', null)).body, OFF);
  assert.deepEqual((await h.save('off', 'ana', null)).body, OFF);
  assert.equal(h.optOut(PHONE), false);

  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal((await h.save('both')).status, 200);
  assert.deepEqual((await h.reset()).body, OFF);
  assert.deepEqual((await h.reset()).body, OFF);

  const oldSignedTime = h.now();
  assert.equal(h.verify(OTHER_PHONE, h.codeOf(await h.request('bia', OTHER_PHONE))), true);
  assert.equal(h.optOut(OTHER_PHONE, { at: oldSignedTime }), true);
  h.advance(MINUTE);
  assert.equal(h.verify(OTHER_PHONE, h.codeOf(await h.request('bia', OTHER_PHONE))), true);
  assert.equal((await h.save('monthly', 'bia')).status, 200);
  h.reload({ onOptOut });
  assert.equal(h.optOut(OTHER_PHONE, { at: oldSignedTime }), false);
  h.allowed.delete('bia');
  assert.equal(h.optOut(OTHER_PHONE), true);
  assert.equal(h.optOut(OTHER_PHONE), false);

  h.advance(MINUTE);
  assert.equal(h.verify(PHONE, h.codeOf(await h.request('caio'))), true);
  assert.equal((await h.save('both', 'caio')).status, 200);
  h.remove('caio');
  assert.deepEqual(observations, [{ uid: 'ana', present: false }, { uid: 'ana', present: false }, { uid: 'bia', present: false }]);
  assert.deepEqual(h.issues, ['metrics', 'metrics']);
});

test('an uncommitted opt-out does not emit an observation', async t => {
  const h = setup(t);
  const observations = [];
  h.reload({ onOptOut: uid => observations.push(uid) });
  assert.equal(h.verify(PHONE, h.codeOf(await h.request())), true);
  assert.equal((await h.save('weekly')).status, 200);

  const dataDir = path.dirname(h.file);
  const moved = dataDir + '-moved';
  fs.renameSync(dataDir, moved);
  try {
    assert.equal((await h.save('off', 'ana', null)).status, 503);
    assert.equal((await h.revoke('ana')).status, 503);
  }
  finally { fs.renameSync(moved, dataDir); }

  assert.equal(h.destination('ana')?.cadence, 'weekly');
  assert.deepEqual(observations, []);
  assert.equal(h.optOut(PHONE), true);
  assert.deepEqual(observations, ['ana']);
});
