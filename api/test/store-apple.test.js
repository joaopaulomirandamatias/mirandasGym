import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAppleHistoryRecovery } from '../billing/store-apple-history.js';
import { createApplePurchaseJournal } from '../billing/store-apple-journal.js';
import { AppleSignedDataError, createAppleStoreBilling } from '../billing/store-apple-routes.js';
import { createAppleStoreRuntime } from '../billing/store-apple-runtime.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';
import { createBuddyStore } from '../coach/buddy/store.js';
import { atomicWrite } from '../durable.js';

const BUNDLE = 'com.budboost.fixture';
const PRODUCT = 'buddy.credits.fixture';
const ID = '2000000200000001';
const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const PURCHASE = { bundleId: BUNDLE, environment: 'Sandbox', transactionId: ID, originalTransactionId: ID,
  productId: PRODUCT, quantity: 1, type: 'Consumable', inAppOwnershipType: 'PURCHASED', transactionReason: 'PURCHASE',
  purchaseDate: NOW - 300_000, signedDate: NOW - 295_000 };

const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
const headers = encode({ alg: 'HS256', kid: 'synthetic-test-only' });
const io = {
  readSession: req => req.bearer,
  readBody: req => req.body,
  json(_res, status, body) { return { status, body }; }
};

function setup(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-apple-store-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'billing', 'apple-store', `${BUNDLE}.enc`);
  const walletFile = path.join(folder, 'wallet.json');
  const secret = randomBytes(32).toString('hex');
  const signingKey = randomBytes(32);
  const accounts = new Set(['alice', 'bob', 'charlie']);
  const pilot = new Set(['alice', 'bob']);
  const eligible = new Set(['alice', 'bob']);
  const cfg = { bundleId: BUNDLE, accounts: pilot, products: [{ productId: PRODUCT, credits: 24 }] };
  const walletState = () => fs.existsSync(walletFile) ? JSON.parse(fs.readFileSync(walletFile, 'utf8')) : {};
  let walletFailure;
  let writes = 0;
  const wallet = {
    eligible: uid => eligible.has(uid),
    setGrant({ userId, orderId, credits, active, refundedCredits = 0, knownOnly, reduceOnly }) {
      writes++;
      if (walletFailure === 'before') throw new Error('temporary storage error');
      const state = walletState();
      if (knownOnly && !state[orderId]) return false;
      if (reduceOnly && (!state[orderId]?.active || !active || (state[orderId].refundedCredits ?? 0) > refundedCredits)) return false;
      const lot = state[orderId] || { userId, credits, spent: 0 };
      assert.equal(lot.credits, credits);
      assert.equal(lot.userId, userId);
      if (refundedCredits) lot.refundedCredits = refundedCredits;
      else delete lot.refundedCredits;
      state[orderId] = { ...lot, active };
      atomicWrite(walletFile, JSON.stringify(state), 0o600);
      if (walletFailure === 'after') throw new Error('lost acknowledgement after wallet write');
      return true;
    }
  };
  const sign = data => {
    const content = `${headers}.${encode(data)}`;
    return `${content}.${createHmac('sha256', signingKey).update(content).digest('base64url')}`;
  };
  const verify = input => {
    const [, payload] = input.split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (sign(data) !== input) throw new AppleSignedDataError();
    return data;
  };
  const verifier = { verifyAndDecodeTransaction: verify, verifyAndDecodeNotification: verify };
  const make = (overrides = {}) => createAppleStoreBilling({ cfg, file, secret, verifier, wallet, ...io,
    now: () => NOW, accountExists: uid => accounts.has(uid), ...overrides });
  let app = make();
  const route = (method, uid, body) => app.routes[method]({ bearer: uid ? { id: uid } : null, body }, {});
  const products = uid => route('GET /api/billing/store/apple/products', uid);
  const token = uid => products(uid).body.appAccountToken;
  const buy = (uid, receipt) => route('POST /api/billing/store/apple/purchase', uid, { signedTransactionInfo: receipt });
  const notification = (notificationType, receipt, fields, data) => sign({ version: '2.0', notificationType,
    notificationUUID: randomUUID(), signedDate: NOW - 500, ...fields,
    data: { environment: 'Sandbox', bundleId: BUNDLE, signedTransactionInfo: receipt, ...data } });
  const notify = notice => route('POST /api/billing/store/apple/notifications', null, { signedPayload: notice });
  const receipt = (uid, fields) => sign({ ...PURCHASE, appAccountToken: token(uid), ...fields });
  const lots = () => Object.values(walletState());
  const spend = count => {
    const state = walletState();
    Object.values(state)[0].spent = count;
    atomicWrite(walletFile, JSON.stringify(state), 0o600);
  };
  return { products, token, buy, notify, receipt, notification, lots, sign, spend, file, folder, secret, cfg, wallet, accounts, pilot,
    restart(overrides) { app = make(overrides); return app; }, writes: () => writes,
    removeUser: uid => app.removeUser(uid), failWallet: phase => { walletFailure = phase; } };
}

test('pilot catalog is isolated by bearer account and keeps a stable UUID across restarts', async t => {
  const f = setup(t);
  assert.equal(f.products(null).status, 404);
  assert.equal(f.products('charlie').status, 404);
  const first = f.products('alice');
  assert.equal(first.status, 200);
  assert.equal(first.body.mode, 'sandbox');
  assert.match(first.body.appAccountToken, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first.body.products, [{ productId: PRODUCT, credits: 24 }]);
  assert.notEqual(f.token('bob'), first.body.appAccountToken);
  const signedTransaction = f.receipt('alice', { appAccountToken: first.body.appAccountToken.toUpperCase(), price: 23_499 });
  const attempts = await Promise.all([f.buy('alice', signedTransaction), f.buy('alice', signedTransaction)]);
  for (const result of attempts) assert.deepEqual(result, { status: 200, body: { status: 'granted' } });
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
  assert.equal(f.writes(), 1);
  f.restart({ cfg: { ...f.cfg, products: [{ productId: PRODUCT, credits: 99 }] } });
  assert.equal(f.token('alice'), first.body.appAccountToken);
  assert.equal((await f.buy('alice', signedTransaction)).status, 200);
  assert.equal(f.writes(), 1);
  const sealed = fs.readFileSync(f.file, 'utf8');
  for (const privateValue of [ID, first.body.appAccountToken, signedTransaction, 'alice']) assert.ok(!sealed.includes(privateValue));
});

test('the v1 journal keeps bounded, account-scoped offer evidence with the original token', t => {
  const f = setup(t);
  const options = { file: f.file, secret: f.secret, bundleId: BUNDLE };
  const journal = createApplePurchaseJournal(options);
  const legacyToken = journal.accountToken('alice');
  assert.equal(journal.accountByUser('alice').offeredProducts, undefined);
  const catalogues = Array.from({ length: 5 }, (_, group) =>
    Array.from({ length: 12 }, (_, number) => `buddy.credits.${group}.${number}`));
  for (const products of catalogues) assert.equal(journal.accountToken('alice', products), legacyToken);
  const latest = catalogues[4][0];
  const bobToken = journal.accountToken('bob', [latest]);
  const reloaded = createApplePurchaseJournal(options);
  const alice = reloaded.accountByToken(legacyToken);
  assert.equal(alice.offeredProducts.length, 48);
  assert.ok(reloaded.wasOffered(alice, latest));
  assert.ok(!reloaded.wasOffered(alice, catalogues[0][0]));
  assert.ok(!reloaded.wasOffered(reloaded.accountByToken(bobToken), catalogues[4][1]));
  assert.notEqual(alice.offeredProducts[0], reloaded.accountByToken(bobToken).offeredProducts[0]);
  assert.ok(!alice.offeredProducts.includes(latest));
  const previous = fs.readFileSync(f.file, 'utf8');
  assert.equal(reloaded.accountToken('alice', catalogues[4]), legacyToken);
  assert.equal(fs.readFileSync(f.file, 'utf8'), previous);
  reloaded.removeUser('alice');
  assert.equal(createApplePurchaseJournal(options).accountByToken(legacyToken), undefined);
});

test('a malformed, tampered, mismatched or unbound signed transaction cannot issue credits', async t => {
  const f = setup(t);
  const receipt = f.receipt('alice');
  const [header, payload] = receipt.split('.');
  const invalid = [
    `${header}.${payload}.tampered`, f.sign(PURCHASE), f.receipt('alice', { environment: 'Production' }),
    f.receipt('alice', { environment: 'Xcode' }), f.receipt('alice', { environment: 'LocalTesting' }),
    f.receipt('alice', { bundleId: 'com.other.app' }), f.receipt('alice', { productId: '__proto__' }),
    f.receipt('alice', { productId: 'unconfigured' }), f.receipt('alice', { quantity: 2 }),
    f.receipt('alice', { type: 'Auto-Renewable Subscription' }), f.receipt('alice', { transactionId: Number(ID) }),
    f.receipt('alice', { originalTransactionId: '1000234545' }), f.receipt('alice', { inAppOwnershipType: 'FAMILY_SHARED' }),
    f.receipt('alice', { revocationDate: null }), f.receipt('alice', { revocationReason: 0 }),
    f.receipt('alice', { signedDate: NOW + 600_000 }), f.receipt('alice', { purchaseDate: null }),
    f.receipt('alice', { appAccountToken: randomUUID() })
  ];
  for (const proof of invalid) assert.deepEqual(await f.buy('alice', proof), { status: 400, body: { code: 'apple-purchase-invalid' } });
  assert.equal((await f.buy('bob', receipt)).status, 400);
  assert.equal((await f.buy(null, receipt)).status, 404);
  assert.deepEqual(f.lots(), []);
});

test('a retired product remains recoverable by its purchase owner without becoming a sale', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const unconfirmed = f.receipt('alice', { transactionId: '290000000000002', originalTransactionId: '290000000000002' });
  const replacement = { productId: 'buddy.credits.next', credits: 36 };
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  f.restart({ cfg: { ...f.cfg, products: [replacement] } });
  assert.deepEqual(f.products('alice').body.products, [replacement]);
  assert.deepEqual(f.products('alice').body.recoveryProductIds, [PRODUCT]);
  assert.deepEqual(f.products('bob').body.recoveryProductIds, []);
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.equal((await f.buy('alice', unconfirmed)).status, 400);
  assert.equal(f.writes(), 1);
});

test('pausing Apple sales leaves the original paired account able to finish a known receipt', async t => {
  const f = setup(t);
  const token = f.token('alice');
  const purchase = f.receipt('alice');
  const fresh = f.receipt('alice', { transactionId: '290000000000002', originalTransactionId: '290000000000002' });
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000 });
  const bob = f.receipt('bob', { transactionId: '290000000000003', originalTransactionId: '290000000000003' });
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.equal((await f.buy('bob', bob)).body.status, 'granted');
  const app = f.restart({ cfg: { ...f.cfg, products: [] } });
  assert.equal(app.available('alice'), false);
  assert.equal(app.canRecover(), false);
  assert.equal(app.canRecover('alice'), true);
  assert.deepEqual(f.products('alice'), { status: 200, body: { mode: 'sandbox', appAccountToken: token,
    products: [], recoveryProductIds: [PRODUCT] } });
  assert.equal(f.products('charlie').status, 404);
  assert.equal((await f.buy(null, purchase)).status, 404);
  assert.equal((await f.buy('bob', purchase)).status, 400);
  assert.equal((await f.buy('alice', fresh)).status, 404);
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  const notice = f.notification('REFUND', refund);
  assert.equal((await f.notify(notice)).status, 200);
  assert.equal((await f.notify(notice)).status, 200);
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  assert.equal(f.writes(), 3);
  assert.deepEqual(f.lots(), [
    { userId: 'alice', credits: 24, spent: 0, active: false },
    { userId: 'bob', credits: 24, spent: 0, active: true }
  ]);
  f.accounts.delete('alice');
  assert.equal(app.canRecover('alice'), false);
  assert.equal(f.products('alice').status, 404);
  f.removeUser('alice');
  f.accounts.add('alice');
  assert.equal(app.canRecover('alice'), false);
  assert.equal((await f.buy('alice', purchase)).status, 404);
  assert.equal((await f.notify(notice)).status, 200);
  assert.equal(f.writes(), 3);
});

test('the V2 envelope and nested transaction are checked before any wallet change', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000, revocationReason: 0 });
  const invalid = [
    f.notification('REFUND', refund).replace(/\.[^.]+$/, '.tampered'),
    f.notification('REFUND', refund.replace(/\.[^.]+$/, '.tampered')),
    f.notification('REFUND', refund, null, { bundleId: 'com.other.fixture' }),
    f.notification('REFUND', refund, null, { environment: 'Production' }),
    f.notification('REFUND', refund, null, { environment: 'Xcode' }),
    f.notification('REFUND', f.receipt('alice', { environment: 'LocalTesting', revocationDate: NOW - 20_000 })),
    f.notification('REFUND', f.receipt('alice', { bundleId: 'com.other.fixture' })),
    f.notification('REFUND', refund, { version: '1.0' }),
    f.notification('REFUND', purchase)
  ];
  for (const notice of invalid) assert.equal((await f.notify(notice)).status, 400);
  assert.equal((await f.notify(f.notification('ONE_TIME_CHARGE', purchase))).status, 200);
  assert.equal((await f.notify(f.notification('REFUND_DECLINED', purchase))).status, 200);
  const otherAccount = f.sign({ ...PURCHASE, appAccountToken: randomUUID(), revocationDate: NOW - 20_000 });
  assert.equal((await f.notify(f.notification('REFUND', otherAccount))).status, 200);
  assert.deepEqual(f.lots(), []);
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  const wrongOwner = f.notification('REFUND', f.receipt('bob', { revocationDate: NOW - 20_000 }));
  assert.equal((await f.notify(wrongOwner)).status, 400);
  assert.equal(f.lots()[0].active, true);
});

test('a refund before the purchase leaves a durable tombstone even after restart', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000, revocationReason: 0 });
  const notice = f.notification('REFUND', refund);
  assert.deepEqual(await f.notify(notice), { status: 200, body: { ok: true } });
  f.restart();
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  assert.equal((await f.buy('alice', refund)).body.status, 'revoked');
  assert.equal((await f.notify(notice)).status, 200);
  assert.equal(f.writes(), 0);
});

test('the first grant uses the signed refund in the configured transaction lookup before the notice arrives', async t => {
  for (const percentage of [25_000, 100_000]) await t.test(percentage === 100_000 ? 'full refund' : 'partial refund', async t => {
    const f = setup(t);
    const purchase = f.receipt('alice');
    const current = f.receipt('alice', { signedDate: NOW - 500, revocationDate: NOW - 2000,
      revocationType: percentage === 100_000 ? 'REFUND_FULL' : 'REFUND_PRORATED', revocationPercentage: percentage });
    let lookups = 0;
    f.restart({ async lookupTransaction(id) {
      assert.equal(id, ID);
      lookups++;
      return { signedTransactionInfo: current };
    } });
    const expected = percentage === 100_000 ? 'revoked' : 'granted';
    assert.deepEqual(await f.buy('alice', purchase), { status: 200, body: { status: expected } });
    assert.equal(lookups, 1);
    const journal = createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
    const row = journal.byKey(journal.purchaseKey(ID));
    assert.equal(row.decision.percentage, percentage);
    assert.deepEqual(f.lots(), percentage === 100_000 ? [] : [{ userId: 'alice', credits: 24, spent: 0, active: true, refundedCredits: 6 }]);

    f.restart({ async lookupTransaction() { lookups++; throw new Error('fixture unavailable'); } });
    assert.equal((await f.buy('alice', purchase)).body.status, expected);
    assert.equal(lookups, 1);
    assert.equal(f.writes(), percentage === 100_000 ? 0 : 1);
  });
});

test('an unavailable, unverifiable or mismatched lookup leaves a first StoreKit grant retryable', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  let response;
  f.restart({ async lookupTransaction() {
    if (!response) throw new Error('fixture transaction not found yet');
    return response;
  } });
  const deferred = { status: 503, body: { code: 'apple-store-temporarily-unavailable' } };
  assert.deepEqual(await f.buy('alice', purchase), deferred);
  for (const signedTransactionInfo of [null, 'malformed', purchase.replace(/\.[^.]+$/, '.invalid'),
    ...[
      { transactionId: '2000000200000002', originalTransactionId: '2000000200000002' }, { productId: 'other.product' },
      { appAccountToken: f.token('bob') }, { environment: 'Production' }, { bundleId: 'com.example.other' },
      { type: 'Non-Consumable' }, { quantity: 2 },
    ].map(fields => f.receipt('alice', fields)),
  ]) {
    response = { signedTransactionInfo };
    assert.deepEqual(await f.buy('alice', purchase), deferred);
  }
  assert.deepEqual(f.lots(), []);
  assert.equal(f.writes(), 0);
  const journal = createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
  const id = journal.purchaseKey(ID);
  assert.deepEqual(journal.byKey(id), { id, userId: 'alice', productId: PRODUCT, quotedCredits: 24 });
  assert.deepEqual(journal.pending(), []);

  response = { signedTransactionInfo: purchase };
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
});

test('a verified receipt holds its quote across a restart and a catalog change until Apple confirms it', async t => {
  const f = setup(t);
  const raw = f.receipt('alice');
  const lookup = async () => { throw new Error('fixture transaction lookup unavailable'); };
  f.restart({ lookupTransaction: lookup });
  assert.equal((await f.buy('alice', raw)).status, 503);
  const paused = { ...f.cfg, products: [] };
  const recovery = f.restart({ cfg: paused });
  assert.equal(recovery.canRecover('alice'), true);
  assert.deepEqual(f.products('alice').body.recoveryProductIds, [PRODUCT]);
  assert.deepEqual(recovery.retryUnfinished(), { attempted: 0, failed: 0 });
  assert.equal((await f.buy('alice', raw)).status, 503);
  assert.equal(f.writes(), 0);

  const repriced = { ...f.cfg, products: [{ productId: PRODUCT, credits: 8 }] };
  f.restart({ cfg: repriced, async lookupTransaction() { return { signedTransactionInfo: raw }; } });
  assert.equal((await f.buy('alice', raw)).body.status, 'granted');
  f.restart({ cfg: paused, lookupTransaction: lookup });
  assert.equal((await f.buy('alice', raw)).body.status, 'granted');
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
  assert.equal(f.writes(), 1);
});

test('the stored quote cannot authorize a first grant for an unavailable account or recreate a deleted purchase', async t => {
  const f = setup(t);
  const raw = f.receipt('alice');
  const lookupTransaction = async () => ({ signedTransactionInfo: raw });
  f.restart({ async lookupTransaction() { throw new Error('fixture unavailable'); } });
  assert.equal((await f.buy('alice', raw)).status, 503);
  const retired = { ...f.cfg, products: [{ productId: 'another.pack', credits: 12 }], accounts: new Set(['bob']) };
  f.restart({ cfg: retired, lookupTransaction });
  assert.equal((await f.buy('alice', raw)).status, 404);
  assert.equal((await f.buy('bob', raw)).status, 400);
  f.accounts.delete('alice');
  f.removeUser('alice');
  f.accounts.add('alice');
  f.restart({ lookupTransaction });
  assert.equal((await f.buy('alice', raw)).status, 400);
  const journal = createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
  const id = journal.purchaseKey(ID);
  assert.deepEqual(journal.byKey(id), { id, erased: true });
  assert.equal(f.writes(), 0);
});

test('a positive transaction lookup cannot overwrite the refund recorded while it was in flight', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000 });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.restart({ async lookupTransaction() { entered.resolve(); return finish.promise; } });
  const pending = f.buy('alice', purchase);
  await entered.promise;
  assert.equal((await f.notify(f.notification('REFUND', refund))).status, 200);
  finish.resolve({ signedTransactionInfo: purchase });
  assert.deepEqual(await pending, { status: 200, body: { status: 'revoked' } });
  assert.deepEqual(f.lots(), []);
  assert.equal(f.writes(), 0);
});

test('the first lookup rechecks account and pilot access before authorizing credits', async t => {
  for (const access of ['erased', 'no longer eligible']) await t.test(access, async t => {
    const f = setup(t);
    const purchase = f.receipt('alice');
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    f.restart({ async lookupTransaction() { entered.resolve(); return finish.promise; } });
    const pending = f.buy('alice', purchase);
    await entered.promise;
    if (access === 'erased') {
      f.accounts.delete('alice');
      f.removeUser('alice');
    } else f.pilot.delete('alice');
    finish.resolve({ signedTransactionInfo: purchase });
    assert.equal((await pending).status, 404);
    assert.equal(f.writes(), 0);
  });
});

test('a concurrent StoreKit confirmation reuses the grant already committed by the same owner', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const bothStarted = Promise.withResolvers();
  const completed = [Promise.withResolvers(), Promise.withResolvers()];
  let entered = 0;
  f.restart({ async lookupTransaction() {
    const request = completed[entered++];
    if (entered === 2) bothStarted.resolve();
    return request.promise;
  } });
  const first = f.buy('alice', purchase);
  const second = f.buy('alice', purchase);
  await bothStarted.promise;
  completed[1].resolve({ signedTransactionInfo: purchase });
  assert.equal((await second).body.status, 'granted');
  completed[0].reject(new Error('fixture timeout'));
  assert.equal((await first).body.status, 'granted');
  assert.equal(f.writes(), 1);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
});

test('the history recovers a missed V2 partial refund once during a pause after removal from the pilot', async t => {
  const f = setup(t);
  assert.equal((await f.buy('alice', f.receipt('alice'))).body.status, 'granted');
  const signedDate = NOW - 140_000;
  const refund = f.receipt('alice', { revocationDate: signedDate - 30, revocationType: 'REFUND_PRORATED', revocationPercentage: 67_932 });
  const payload = f.notification('REFUND', refund, { signedDate });
  const { replayNotification } = f.restart({ cfg: { ...f.cfg, products: [], accounts: new Set() } });
  const history = createAppleHistoryRecovery({ dataDir: f.folder, bundleId: BUNDLE, secret: f.secret, replayNotification,
    now: () => NOW, client: { async getNotificationHistory(_token, { startDate, endDate }) {
      const notificationHistory = startDate <= signedDate && signedDate <= endDate ? [{ signedPayload: payload }] : [];
      return { notificationHistory, hasMore: false };
    } } });
  for (let i = 0; i < 5; i++) await history.run();
  const final = await history.run();
  assert.equal(final.incomplete, false);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true, refundedCredits: 16 }]);
  assert.equal((await f.notify(payload)).status, 200);
  assert.equal(f.writes(), 2);
});

test('a later signed refund reversal restores the same unspent credits across reordered deliveries', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  await f.buy('alice', purchase);
  f.spend(7);
  const refundTime = NOW - 20_000;
  const refund = f.receipt('alice', { revocationDate: refundTime, revocationPercentage: 100_000 });
  const originalRefund = f.notification('REFUND', refund, { signedDate: refundTime + 500 });
  const earlierReversal = f.notification('REFUND_REVERSED', purchase, { signedDate: refundTime + 250 });
  const newerReversal = f.notification('REFUND_REVERSED', purchase, { signedDate: refundTime + 1000 });
  assert.equal((await f.notify(originalRefund)).status, 200);
  assert.equal((await f.notify(earlierReversal)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 7, active: false }]);
  f.restart();
  assert.equal((await f.notify(newerReversal)).status, 200);
  assert.equal((await f.notify(originalRefund)).status, 200);
  assert.equal((await f.notify(newerReversal)).status, 200);
  assert.equal((await f.buy('alice', refund)).body.status, 'granted');
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 7, active: true }]);
  assert.equal(f.writes(), 3);
  const newestRefund = f.notification('REFUND', f.receipt('alice', { revocationDate: refundTime + 750 }),
    { signedDate: refundTime + 2000 });
  assert.equal((await f.notify(newestRefund)).status, 200);
  assert.equal((await f.notify(newerReversal)).status, 200);
  assert.equal(f.lots()[0].active, false);
});

test('standalone signed reversals wait for native confirmation', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000 });
  await f.notify(f.notification('REFUND_REVERSED', purchase));
  await f.notify(f.notification('REFUND', refund, { signedDate: NOW - 1000 }));
  assert.deepEqual(f.lots(), []);
  assert.equal((await f.buy('alice', refund)).body.status, 'revoked');
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
});

test('an early signed partial refund waits for purchase confirmation and reduces the initial grant', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 67_932 });
  const notice = f.notification('REFUND', refund);
  assert.deepEqual(await f.notify(notice), { status: 200, body: { ok: true } });
  assert.deepEqual(f.lots(), []);
  f.restart();
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.equal((await f.buy('alice', refund)).body.status, 'granted');
  assert.equal((await f.notify(notice)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true, refundedCredits: 16 }]);
  assert.equal(f.writes(), 1);
});

test('a full refund during a pause blocks the first grant for a purchase with a known partial refund', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const otherId = '2000000200000002';
  const unrelated = { productId: 'other.catalog.product', transactionId: otherId, originalTransactionId: otherId };
  const unknown = f.receipt('alice', unrelated);
  const partial = f.receipt('alice', {
    revocationDate: NOW - 30_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 25_000
  });
  const refundProof = {
    revocationDate: NOW - 20_000, revocationType: 'REFUND_FULL', revocationPercentage: 100_000
  };
  const full = f.receipt('alice', refundProof);
  const wrongOwner = f.receipt('bob', refundProof);
  const unknownRefund = f.receipt('alice', { ...refundProof, ...unrelated });
  assert.equal((await f.notify(f.notification('REFUND', partial, { signedDate: NOW - 29_000 }))).status, 200);
  assert.equal(f.writes(), 0);

  f.restart({ cfg: { ...f.cfg, products: [] } });
  assert.equal(f.products('alice').status, 404);
  assert.equal((await f.notify(f.notification('REFUND', unknownRefund))).status, 200);
  assert.equal((await f.notify(f.notification('REFUND', full))).status, 200);
  assert.deepEqual(await f.buy('alice', purchase), { status: 200, body: { status: 'revoked' } });
  assert.equal((await f.notify(f.notification('REFUND', wrongOwner))).status, 400);
  assert.equal((await f.buy('alice', unknown)).status, 404);

  f.restart();
  assert.deepEqual(await f.buy('alice', purchase), { status: 200, body: { status: 'revoked' } });
  assert.deepEqual(f.lots(), []);
  assert.equal(f.writes(), 0);
});

test('paused Apple history records a first refund for an offered purchase without granting its old JWS', async t => {
  const f = setup(t);
  const token = f.token('alice');
  const reversedId = '2100000200000002';
  const signPurchase = (transactionId, fields) =>
    f.sign({ ...PURCHASE, transactionId, originalTransactionId: transactionId, appAccountToken: token, ...fields });
  const purchase = signPurchase(ID);
  const reversedPurchase = signPurchase(reversedId);
  const signedDate = NOW - 150_000;
  const refundProof = { signedDate: signedDate - 600, revocationDate: signedDate - 700,
    revocationType: 'REFUND_FULL', revocationPercentage: 100_000 };
  const full = f.notification('REFUND', signPurchase(ID, refundProof), { signedDate });
  const reversed = f.notification('REFUND_REVERSED', reversedPurchase, { signedDate: signedDate + 500 });
  const earlierRefund = f.notification('REFUND', signPurchase(reversedId, refundProof), { signedDate });

  f.restart({ cfg: { ...f.cfg, products: [{ productId: 'another.credits.pack', credits: 12 }] } });
  const bobToken = f.token('bob');
  const unrelatedId = '2100000200000003';
  const wrongOwnerId = '2100000200000004';
  const unrelatedSku = f.notification('REFUND', signPurchase(unrelatedId, {
    ...refundProof, productId: 'another.credits.pack',
  }), { signedDate });
  const otherAccount = f.notification('REFUND', signPurchase(wrongOwnerId, {
    ...refundProof, appAccountToken: bobToken,
  }), { signedDate });
  const paused = f.restart({ cfg: { ...f.cfg, products: [], accounts: new Set() } });
  assert.equal(f.products('alice').status, 404);
  assert.equal((await f.buy('alice', purchase)).status, 404);
  const journal = () => createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
  const recorded = id => {
    const store = journal();
    return store.byKey(store.purchaseKey(id));
  };
  assert.equal(recorded(ID), undefined);
  const history = createAppleHistoryRecovery({
    dataDir: f.folder, bundleId: BUNDLE, secret: f.secret, replayNotification: paused.replayNotification, now: () => NOW,
    client: { async getNotificationHistory(_token, { startDate, endDate }) {
      const notificationHistory = startDate <= signedDate && endDate >= signedDate + 500
        ? [unrelatedSku, otherAccount, reversed, earlierRefund, full].map(signedPayload => ({ signedPayload })) : [];
      return { notificationHistory, hasMore: false };
    } }
  });
  for (let i = 0; i < 4; i++) await history.run();
  const recovered = await history.run();
  assert.equal(recovered.incomplete, false);
  assert.equal(recovered.replayed, 5);
  assert.equal(recorded(unrelatedId), undefined);
  assert.equal(recorded(wrongOwnerId), undefined);
  assert.equal(recorded(ID).decision.percentage, 100_000);
  assert.equal(recorded(ID).credits, undefined);
  assert.equal(recorded(reversedId).decision.percentage, 0);
  assert.equal(recorded(reversedId).credits, undefined);
  assert.deepEqual(f.lots(), []);
  assert.deepEqual(f.products('alice').body.products, []);

  f.restart();
  const previous = fs.readFileSync(f.file, 'utf8');
  assert.equal((await f.notify(full)).status, 200);
  assert.equal((await f.notify(earlierRefund)).status, 200);
  assert.equal((await f.notify(f.notification('REFUND', signPurchase(ID, {
    ...refundProof, appAccountToken: bobToken,
  }), { signedDate: signedDate + 1 }))).status, 400);
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  assert.equal(fs.readFileSync(f.file, 'utf8'), previous);
  assert.deepEqual(f.lots(), []);
  assert.equal((await f.buy('alice', reversedPurchase)).body.status, 'granted');
  assert.equal(f.writes(), 1);
});

test('the paused Apple history can reverse a partial refund before the first wallet grant', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const signedDate = NOW - 140_000;
  const partial = f.receipt('alice', {
    revocationDate: signedDate - 10_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 25_000
  });
  assert.equal((await f.notify(f.notification('REFUND', partial, { signedDate: signedDate - 9000 }))).status, 200);
  const reversal = f.notification('REFUND_REVERSED', purchase, { signedDate });
  const paused = f.restart({ cfg: { ...f.cfg, products: [] } });
  const history = createAppleHistoryRecovery({
    dataDir: f.folder, bundleId: BUNDLE, secret: f.secret, replayNotification: paused.replayNotification,
    now: () => NOW,
    client: { async getNotificationHistory(_token, { startDate, endDate }) {
      const notificationHistory = startDate <= signedDate && signedDate <= endDate ? [{ signedPayload: reversal }] : [];
      return { notificationHistory, hasMore: false };
    } }
  });
  for (let i = 0; i < 4; i++) await history.run();
  const recovered = await history.run();
  assert.equal(recovered.incomplete, false);
  assert.equal(recovered.replayed, 1);
  assert.equal((await f.buy('alice', purchase)).status, 404);
  assert.deepEqual(f.lots(), []);

  f.restart();
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
  assert.equal(f.writes(), 1);
});

test('a native partial first receipt is grantable, including a fraction below one credit and a zero-percent refund', async t => {
  const f = setup(t);
  const first = f.receipt('alice', { revocationDate: NOW - 10_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 15 });
  assert.equal((await f.buy('alice', first)).body.status, 'granted');
  assert.equal(f.lots()[0].refundedCredits ?? 0, 0);
  const secondId = '2000000200000002';
  const second = f.receipt('alice', { transactionId: secondId, originalTransactionId: secondId,
    revocationDate: NOW - 10_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 0 });
  assert.equal((await f.buy('alice', second)).body.status, 'granted');
  assert.equal(f.lots().length, 2);
  assert.equal(f.lots()[1].refundedCredits ?? 0, 0);
  const thirdId = '2000000200000003';
  const third = f.receipt('alice', { transactionId: thirdId, originalTransactionId: thirdId,
    revocationDate: NOW - 10_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 29_000 });
  assert.equal((await f.buy('alice', third)).body.status, 'granted');
  assert.equal(f.lots()[2].refundedCredits, 6);
});

test('partial snapshots replace the refunded amount, are ordered, and reverse without reissuing spent credits', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  await f.buy('alice', purchase);
  f.spend(7);
  const partial = (percentage, signedDate) => f.notification('REFUND', f.receipt('alice', {
    revocationDate: NOW - 25_000, revocationType: 'REFUND_PRORATED', revocationPercentage: percentage
  }), { signedDate });
  const earlier = partial(50_000, NOW - 20_000);
  const latest = partial(25_000, NOW - 10_000);
  for (const notice of [earlier, latest, earlier, latest]) assert.equal((await f.notify(notice)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 7, active: true, refundedCredits: 6 }]);
  const full = partial(100_000, NOW - 9_000);
  assert.equal((await f.notify(full)).status, 200);
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  const reversal = f.notification('REFUND_REVERSED', purchase, { signedDate: NOW - 5_000 });
  for (const notice of [reversal, full, latest, reversal]) assert.equal((await f.notify(notice)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 7, active: true }]);
  f.restart();
  assert.equal((await f.notify(full)).status, 200);
  assert.equal(f.writes(), 5);
});

test('invalid percentages and mismatched partial proof cannot change a purchase', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  await f.buy('alice', purchase);
  const date = NOW - 20_000;
  const bad = [undefined, null, -1, 100_001, 1.2, '25000'].map(revocationPercentage =>
    f.receipt('alice', { revocationDate: date, revocationType: 'REFUND_PRORATED', revocationPercentage }));
  bad.push(f.receipt('alice', { revocationType: 'REFUND_PRORATED', revocationPercentage: 25_000 }),
    f.receipt('alice', { revocationDate: date, revocationType: 'REFUND_FULL', revocationPercentage: 25_000 }));
  for (const proof of bad) {
    assert.equal((await f.buy('alice', proof)).status, 400);
    assert.equal((await f.notify(f.notification('REFUND', proof))).status, 400);
  }
  const valid = f.receipt('alice', { revocationDate: date, revocationType: 'REFUND_PRORATED', revocationPercentage: 25_000 });
  assert.equal((await f.buy('alice', f.receipt('alice', { productId: undefined }))).status, 400);
  assert.equal((await f.buy('bob', valid)).status, 400);
  assert.equal((await f.notify(f.notification('REFUND_REVERSED', valid))).status, 400);
  assert.equal((await f.notify(f.notification('REFUND', valid.replace(/\.[^.]+$/, '.tampered')))).status, 400);
  assert.equal(f.writes(), 1);
});

test('partial refunds resume after a wallet acknowledgement is lost and respect legacy journal decisions', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  await f.buy('alice', purchase);
  f.spend(8);
  const journal = createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
  const id = journal.purchaseKey(ID);
  journal.save({ ...journal.byKey(id), decision: { at: NOW - 40_000, revoked: true }, pending: true });
  assert.deepEqual(f.restart().retryUnfinished(), { attempted: 1, failed: 0 });
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  assert.equal(f.lots()[0].active, false);

  const prorated = f.receipt('alice', { revocationDate: NOW - 25_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 33_333 });
  const notice = f.notification('REFUND', prorated, { signedDate: NOW - 20_000 });
  f.failWallet('after');
  assert.equal((await f.notify(notice)).status, 503);
  assert.equal(f.lots()[0].refundedCredits, 7);
  f.failWallet(null);
  assert.deepEqual(f.restart().retryUnfinished(), { attempted: 1, failed: 0 });
  assert.equal((await f.notify(notice)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 8, active: true, refundedCredits: 7 }]);
  assert.equal((await f.notify(f.notification('REFUND_REVERSED', purchase))).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 8, active: true }]);
});

test('the real Buddy wallet preserves old lots and cancels a reservation that a partial refund exhausts', async t => {
  const f = setup(t);
  const dir = path.join(f.folder, 'buddy');
  const store = createBuddyStore({ dir, secret: f.secret, now: () => NOW });
  store.write('alice', { ...store.read('alice'), plan: 'buddy', consent: { version: 1 } });
  let handleAnswer;
  let pauseAnswer = false;
  const answer = { ok: true, answer: 'Treino fictício.', sources: [] };
  const buddy = createBuddyRoutes({ ...io, dir, secret: f.secret, enabled: true, now: () => NOW, userById: uid => ({ id: uid }),
    answer: () => pauseAnswer ? new Promise(resolve => { handleAnswer = resolve; }) : answer });
  f.restart({ wallet: buddy.wallet, cfg: { ...f.cfg, products: [{ productId: PRODUCT, credits: 3 }] } });
  const route = (name, body) => buddy.routes[name]({ bearer: { id: 'alice' }, body }, {});
  const question = () => ({ requestId: `${NOW}-${randomUUID()}`, question: 'Como caminhar?' });
  const balance = async () => (await route('GET /api/buddy')).body.credits;

  const purchase = f.receipt('alice');
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  // This top-up uses the old wallet shape, representing a different provider's purchase.
  buddy.wallet.setGrant({ userId: 'alice', orderId: 'other_order', credits: 5, active: true });
  assert.equal(await balance(), 8);
  assert.equal((await route('POST /api/buddy/chat', question())).body.credits, 7);

  pauseAnswer = true;
  const pending = route('POST /api/buddy/chat', question());
  await Promise.resolve();
  assert.ok(handleAnswer);
  assert.equal(await balance(), 6);
  const signedRefund = f.receipt('alice', { revocationDate: NOW - 20_000, revocationType: 'REFUND_PRORATED', revocationPercentage: 90_000 });
  f.pilot.delete('alice');
  assert.equal((await f.notify(f.notification('REFUND', signedRefund, { signedDate: NOW - 1000 }))).status, 200);
  assert.equal(await balance(), 5);
  assert.deepEqual(f.restart({ wallet: buddy.wallet }).retryUnfinished(), { attempted: 0, failed: 0 });
  handleAnswer(answer);
  assert.equal((await pending).body.code, 'cancelled');
  const [apple, other] = store.read('alice').topups;
  assert.equal(apple.spent, 1);
  assert.equal(apple.refundedCredits, 2);
  assert.deepEqual(other, { orderId: 'other_order', credits: 5, spent: 0, active: true });
  assert.equal((await f.notify(f.notification('REFUND_REVERSED', purchase))).status, 200);
  assert.equal(await balance(), 7);

  const fullRefund = f.receipt('alice', { revocationDate: NOW - 300 });
  const refundNotice = f.notification('REFUND', fullRefund, { signedDate: NOW - 250 });
  const reversal = f.notification('REFUND_REVERSED', purchase, { signedDate: NOW - 200 });
  assert.equal((await f.notify(refundNotice)).status, 200);
  assert.equal(await balance(), 5);
  for (const notice of [reversal, refundNotice, reversal]) assert.equal((await f.notify(notice)).status, 200);
  assert.equal(await balance(), 7);
  assert.deepEqual(f.restart({ wallet: buddy.wallet }).retryUnfinished(), { attempted: 0, failed: 0 });
  assert.equal(store.read('alice').topups[0].spent, 1);
  assert.deepEqual(store.read('alice').topups[1], other);
});

test('during a pause a reversal cannot create a lot where the wallet grant never completed', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000 });
  f.failWallet('before');
  assert.equal((await f.buy('alice', purchase)).status, 503);
  f.failWallet(null);
  f.pilot.delete('alice');
  f.restart();
  assert.equal((await f.notify(f.notification('REFUND', refund, { signedDate: NOW - 1000 }))).status, 200);
  assert.equal((await f.notify(f.notification('REFUND_REVERSED', purchase))).status, 200);
  assert.deepEqual(f.lots(), []);
  assert.equal((await f.buy('alice', purchase)).status, 404);
  assert.deepEqual(f.restart().retryUnfinished(), { attempted: 1, failed: 1 });
  f.pilot.add('alice');
  assert.deepEqual(f.restart().retryUnfinished(), { attempted: 1, failed: 0 });
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
});

test('a full refund before the first wallet write cannot leave a lot for a later reversal to activate', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 20_000 });
  const refundNotice = f.notification('REFUND', refund, { signedDate: NOW - 1000 });
  const reversal = f.notification('REFUND_REVERSED', purchase);
  const recorded = () => {
    const journal = createApplePurchaseJournal({ file: f.file, secret: f.secret, bundleId: BUNDLE });
    return journal.byKey(journal.purchaseKey(ID));
  };

  f.failWallet('before');
  assert.equal((await f.buy('alice', purchase)).status, 503);
  assert.deepEqual([recorded().credits, recorded().pending], [24, true]);
  assert.deepEqual(f.lots(), []);
  f.failWallet(null);
  assert.equal((await f.notify(refundNotice)).status, 200);
  assert.deepEqual([recorded().decision.percentage, recorded().pending], [100_000, false]);

  const paused = { ...f.cfg, products: [], accounts: new Set() };
  f.restart({ cfg: paused });
  assert.equal((await f.buy('alice', purchase)).body.status, 'revoked');
  assert.equal((await f.notify(reversal)).status, 200);
  assert.equal((await f.notify(refundNotice)).status, 200);
  assert.deepEqual(f.restart({ cfg: paused }).retryUnfinished(), { attempted: 1, failed: 1 });
  assert.deepEqual([recorded().decision.percentage, recorded().pending], [0, true]);
  assert.deepEqual(f.lots(), []);

  const eligible = f.restart();
  assert.deepEqual(eligible.retryUnfinished(), { attempted: 1, failed: 0 });
  assert.deepEqual(eligible.retryUnfinished(), { attempted: 0, failed: 0 });
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: true }]);
});

test('a confirmed purchase can finish its interrupted grant when sales pause and its owner is still eligible', async t => {
  for (const percentage of [0, 25_000]) await t.test(percentage ? 'partial refund' : 'full balance', async t => {
    const f = setup(t);
    const purchase = f.receipt('alice');
    const partial = f.receipt('alice', { revocationDate: NOW - 20_000, revocationType: 'REFUND_PRORATED', revocationPercentage: percentage });
    let lookups = 0;
    f.restart({ async lookupTransaction() { lookups++; return { signedTransactionInfo: purchase }; } });
    f.failWallet('before');
    assert.equal((await f.buy('alice', purchase)).status, 503);
    f.failWallet(null);
    const paused = f.restart({ cfg: { ...f.cfg, products: [] }, async lookupTransaction() {
      lookups++;
      throw new Error('transaction lookup unavailable after restart');
    } });
    assert.equal(paused.available('alice'), false);
    assert.deepEqual(f.products('alice').body.products, []);
    if (percentage) assert.equal((await f.notify(f.notification('REFUND', partial))).status, 200);
    else assert.deepEqual(paused.retryUnfinished(), { attempted: 1, failed: 0 });
    assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
    const [lot] = f.lots();
    assert.equal(lot.active, true);
    assert.equal(lot.credits - (lot.refundedCredits ?? 0), percentage ? 18 : 24);
    assert.equal(f.lots().length, 1);
    assert.equal(lookups, 1);
  });
});

test('retry after lost wallet acknowledgements restores grant and refund without duplicating credits', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  f.failWallet('after');
  assert.equal((await f.buy('alice', purchase)).status, 503);
  assert.equal(f.lots()[0].active, true);
  f.failWallet(null);
  const restarted = f.restart();
  assert.deepEqual(restarted.retryUnfinished(), { attempted: 1, failed: 0 });
  assert.deepEqual(restarted.retryUnfinished(), { attempted: 0, failed: 0 });
  const refund = f.notification('REFUND', f.receipt('alice', { revocationDate: NOW - 20_000 }));
  f.failWallet('before');
  assert.equal((await f.notify(refund)).status, 503);
  assert.equal(f.lots()[0].active, true);
  f.failWallet(null);
  assert.deepEqual(f.restart().retryUnfinished(), { attempted: 1, failed: 0 });
  assert.equal((await f.notify(refund)).status, 200);
  assert.deepEqual(f.lots(), [{ userId: 'alice', credits: 24, spent: 0, active: false }]);
});

test('erased and disabled accounts do not acquire credits through a late notification or signature wait', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  const refund = f.receipt('alice', { revocationDate: NOW - 100 });
  await f.buy('alice', purchase);
  f.accounts.delete('alice');
  f.removeUser('alice');
  assert.equal((await f.notify(f.notification('REFUND', refund))).status, 200);
  assert.equal(f.writes(), 1);
  const bob = f.receipt('bob');
  assert.equal((await f.buy('bob', bob)).status, 400);
  f.accounts.add('alice');
  f.restart();
  assert.equal((await f.buy('alice', purchase)).status, 400);
  assert.equal((await f.buy('alice', f.receipt('alice'))).status, 400);
  const signedDecoded = { ...PURCHASE, transactionId: '40000000001', originalTransactionId: '40000000001', appAccountToken: f.token('bob') };
  let finish;
  f.restart({ verifier: { verifyAndDecodeTransaction: () => new Promise(resolve => { finish = resolve; }) } });
  const pending = f.buy('bob', bob);
  await Promise.resolve();
  f.accounts.delete('bob');
  finish(signedDecoded);
  assert.equal((await pending).status, 404);
  assert.equal(f.writes(), 1);
});

test('the off-by-default runtime can erase the journal without an active StoreKit configuration', async t => {
  const f = setup(t);
  const proof = f.receipt('alice');
  await f.buy('alice', proof);
  const base = { dataDir: f.folder, origin: 'https://fixture.example', secret: f.secret, wallet: f.wallet, ...io,
    accountExists: uid => f.accounts.has(uid) };
  const off = createAppleStoreRuntime({ ...base, env: {} });
  assert.equal(off.enabled, false);
  assert.equal(off.canRecover(), false);
  assert.equal(off.canRecover('alice'), false);
  assert.deepEqual(off.routes, {});
  off.removeUser('alice');
  f.restart();
  assert.equal((await f.buy('alice', proof)).status, 400);
});

test('the official verifier stays in Sandbox during a pause, a missing catalog or a history configuration error', async t => {
  const f = setup(t);
  const purchase = f.receipt('alice');
  assert.equal((await f.buy('alice', purchase)).body.status, 'granted');
  const base = { dataDir: f.folder, origin: 'https://fixture.example', secret: f.secret, wallet: f.wallet, ...io,
    accountExists: uid => f.accounts.has(uid) };
  const env = { APPLE_STORE_PILOT: '1', APPLE_STORE_BUNDLE_ID: BUNDLE,
    APPLE_STORE_ACCOUNTS: 'alice', APPLE_STORE_PRODUCTS: JSON.stringify(f.cfg.products) };
  let invalid = 0;
  const runtime = (overrides = {}, options = {}) => createAppleStoreRuntime({ ...base,
    env: { ...env, ...overrides }, onConfigurationError: () => { invalid++; }, ...options });
  const unsigned = `${encode({ alg: 'none' })}.${encode(PURCHASE)}.signature`;
  assert.equal(runtime({ APPLE_STORE_PILOT: '0' }, { dataDir: path.join(f.folder, 'empty') }).enabled, false);
  assert.equal(runtime({}, { origin: 'http://fixture.example' }).enabled, false);
  assert.equal(runtime().available('alice'), true);
  for (const overrides of [{ APPLE_STORE_PILOT: '0' }, { APPLE_STORE_ACCOUNTS: '' }, { APPLE_STORE_PRODUCTS: '[]' },
    { APPLE_STORE_ISSUER_ID: '9280e87a-ae91-4880-897b-f8aa89535139' }]) {
    const recover = runtime(overrides);
    assert.equal(recover.enabled, true);
    assert.equal(recover.available('alice'), false);
    assert.equal(recover.canRecover('alice'), true);
    assert.equal(recover.history.enabled, false);
    const result = await recover.routes['POST /api/billing/store/apple/purchase']({ bearer: { id: 'alice' },
      body: { signedTransactionInfo: unsigned } }, {});
    assert.deepEqual(result, { status: 400, body: { code: 'apple-purchase-invalid' } });
    const notification = await recover.routes['POST /api/billing/store/apple/notifications']({ body: { signedPayload: unsigned } }, {});
    assert.deepEqual(notification, { status: 400, body: { code: 'apple-purchase-invalid' } });
  }
  assert.equal(invalid, 4);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const paused = runtime({ APPLE_STORE_PILOT: '0', APPLE_STORE_KEY_ID: 'SYNTHETIC1',
    APPLE_STORE_ISSUER_ID: '9280e87a-ae91-4880-897b-f8aa89535139',
    APPLE_STORE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  assert.equal(paused.available('alice'), false);
  assert.equal(paused.history.enabled, true);
  let lookedUp = false;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.origin, 'https://api.storekit-sandbox.apple.com');
    lookedUp = true;
    return Response.json({ notificationHistory: [], hasMore: false });
  });
  assert.equal((await paused.history.run()).providerUnavailable, false);
  assert.equal(lookedUp, true);
  assert.equal(f.writes(), 1);
});
