import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createGooglePlayBilling } from '../billing/store-google-routes.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';

const BASE = '/api/billing/store/google-play';
const PACKAGE = 'com.example.playtest';
const PRODUCT = 'fixture_pack';
const PACKAGE_SUBSCRIPTION = 'projects/test-fixture/subscriptions/play-notices';
const ACKNOWLEDGED = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
const NEW = 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';
const CONSUMED = 'CONSUMPTION_STATE_CONSUMED';
const NOW = Date.parse('2026-02-28T13:00:00Z');

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'google-store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'play.enc');
  const cfg = { packageName: PACKAGE, accounts: new Set(['ana', 'caio']), products: [{ productId: PRODUCT, credits: 10 }] };
  const users = new Set(['ana', 'caio', 'dora']);
  const enabled = new Set(users);
  const verified = new Map();
  const grants = new Map();
  const lookupCalls = [];
  const consumeCalls = [];
  const effects = [];
  let failWallet = false;
  let nextNotice = 0;
  const provider = {
    packageName: PACKAGE,
    async lookupPurchase(token) { lookupCalls.push(token); return verified.get(token); },
    async consumePurchase(product, token) {
      consumeCalls.push([product, token]);
      if (options.consume) await options.consume({ token, calls: consumeCalls.length, markConsumed });
      markConsumed(token);
    }
  };
  function markConsumed(token) {
    const prior = verified.get(token);
    const line = prior.productLineItem[0];
    verified.set(token, { ...prior, acknowledgementState: ACKNOWLEDGED,
      productLineItem: [{ ...line, productOfferDetails: { ...line.productOfferDetails, consumptionState: CONSUMED } }] });
  }
  const wallet = {
    eligible: uid => enabled.has(uid),
    setGrant(input) {
      if (failWallet) throw new Error('failing storage fixture');
      if (!users.has(input.userId)) return;
      const current = grants.get(input.orderId);
      if (current?.active === input.active) return;
      effects.push(input);
      grants.set(input.orderId, input);
    }
  };
  const construct = () => createGooglePlayBilling({ cfg, file, secret: 'mock-journal-secret-long', provider, now: () => NOW, wallet: options.wallet || wallet,
    readSession: req => users.has(req.uid) ? { id: req.uid } : null, readBody: async req => req.body,
    accountExists: uid => users.has(uid), pushSubscription: PACKAGE_SUBSCRIPTION, verifyPushToken: async token => token === 'fake.google.jwt',
    json: (res, status, body) => Object.assign(res, { status, body }) });
  let current = construct();

  async function call(route, req) {
    const res = {};
    await current.routes[route](req, res);
    return res;
  }
  const catalog = (uid = 'ana') => call(`GET ${BASE}`, { uid });
  const submit = (token, uid = 'ana', productId = PRODUCT) => call(`POST ${BASE}/purchases`, { uid, body: { productId, purchaseToken: token } });
  async function receipt(token, { uid = 'ana', orderId = 'GPA.1-2-3-4', productId = PRODUCT, quantity = 1, remaining = 1,
    state = 'PURCHASED', consumption = NEW, ...overrides } = {}) {
    const binding = (await catalog(uid)).body.obfuscatedAccountId;
    const data = { obfuscatedExternalAccountId: binding, orderId, purchaseStateContext: { purchaseState: state },
      testPurchaseContext: { fopType: 'TEST' }, acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      purchaseCompletionTime: '2026-02-28T12:30:00Z', productLineItem: [{ productId,
        productOfferDetails: { quantity, refundableQuantity: remaining, consumptionState: consumption } }], ...overrides };
    verified.set(token, data);
    return data;
  }
  const rtdn = (notice, { authorization = 'Bearer fake.google.jwt', subscription = PACKAGE_SUBSCRIPTION, id = `fixture-${++nextNotice}` } = {}) =>
    call(`POST ${BASE}/rtdn`, { headers: { authorization }, body: { subscription, message: { messageId: id,
      data: Buffer.from(JSON.stringify({ packageName: PACKAGE, ...notice })).toString('base64') } } });
  const voided = (purchaseToken, orderId, opts) => rtdn({ voidedPurchaseNotification: { purchaseToken, orderId, productType: 2, refundType: 1 } }, opts);
  const total = uid => [...grants.values()].filter(data => data.userId === (uid || 'ana') && data.active).reduce((sum, row) => sum + row.credits, 0);
  return { catalog, submit, receipt, verified, rtdn, voided, total, lookupCalls, consumeCalls, effects, file, cfg, users, enabled,
    construct, restart: () => { current = construct(); }, retry: () => current.retryUnfinished(), remove: uid => current.removeUser(uid),
    setWalletFailure: value => { failWallet = value; } };
}

test('feature-off registers no routes and the pilot requires an authenticated notification channel', t => {
  assert.deepEqual(createGooglePlayBilling({ cfg: null }).routes, {});
  const f = fixture(t);
  assert.throws(() => createGooglePlayBilling({ cfg: f.cfg, secret: 'mock-journal-secret-long',
    provider: { packageName: PACKAGE, lookupPurchase() {}, consumePurchase() {} } }), /revocation channel/);
});

test('a single verified test pack binds the Play purchase to the signed-in BudBoost account', async t => {
  const f = fixture(t);
  const token = 'receipt-bound-123';
  assert.equal((await f.catalog('dora')).status, 404);
  assert.equal((await f.catalog('missing')).status, 404);
  const snapshot = (await f.catalog()).body;
  assert.match(snapshot.obfuscatedAccountId, /^[\w-]{43}$/);
  assert.notEqual(snapshot.obfuscatedAccountId, (await f.catalog('caio')).body.obfuscatedAccountId);
  assert.deepEqual(snapshot.products, [{ productId: PRODUCT, credits: 10 }]);
  await f.receipt(token);
  assert.equal((await f.submit(token, 'caio')).status, 400);
  assert.equal(f.effects.length, 0);
  // Closing the individual plan while the checkout finishes preserves this paid recarga.
  f.enabled.delete('ana');
  assert.equal((await f.catalog()).status, 404);
  const first = await f.submit(token);
  assert.deepEqual(first.body, { status: 'granted', credits: 10 });
  assert.equal(f.total(), 10);
  assert.equal(f.total('caio'), 0);
  assert.deepEqual(f.consumeCalls, [[PRODUCT, token]]);
  assert.equal((await f.submit(token, 'caio')).status, 400);
  assert.equal((await f.submit(token, 'dora')).status, 404);
  assert.equal(f.effects.length, 1);
});

test('unbound, mismatched, malformed, future, real production and already consumed purchases issue no credits', async t => {
  const f = fixture(t);
  const cases = [
    { obfuscatedExternalAccountId: undefined }, { testPurchaseContext: undefined }, { packageName: 'com.example.foreign' },
    { productId: 'wrong_pack' }, { quantity: 2 }, { consumption: CONSUMED }, { orderId: 'invalid' },
    { purchaseCompletionTime: '2026-02-31T12:30:00Z' }, { purchaseCompletionTime: '2026-02-28T20:00:00Z' },
    { purchaseCompletionTime: undefined }, { state: 'PURCHASE_STATE_UNSPECIFIED' }, { productLineItem: [] },
  ];
  for (const [index, fields] of cases.entries()) {
    const token = `invalid-token-${index}`;
    await f.receipt(token, fields);
    assert.equal((await f.submit(token)).body.code, 'store-purchase-invalid');
  }
  assert.equal(f.effects.length, 0);
  assert.equal(f.consumeCalls.length, 0);
  assert.equal((await f.submit('testtoken-product', 'ana', 'nonconfigured')).status, 400);
  assert.equal(f.lookupCalls.length, cases.length);
});

test('a pending payment is inert and a later verified notice can deliver the same pack while the app is offline', async t => {
  const f = fixture(t);
  const token = 'receipt-pending-123';
  const pending = await f.receipt(token, { state: 'PENDING', purchaseCompletionTime: undefined });
  assert.deepEqual(await f.submit(token), { status: 202, body: { status: 'pending' } });
  const notice = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 1, purchaseToken: token } };
  assert.equal((await f.rtdn(notice, { id: 'payment-notice' })).status, 503);
  assert.equal(f.total(), 0);
  f.verified.set(token, { ...pending, purchaseStateContext: { purchaseState: 'PURCHASED' }, purchaseCompletionTime: '2026-02-28T12:30:00Z' });
  assert.equal((await f.rtdn(notice, { id: 'payment-notice' })).status, 200);
  assert.equal((await f.rtdn(notice, { id: 'payment-notice' })).status, 200);
  assert.equal(f.total(), 10);
  assert.equal(f.consumeCalls.length, 1);
  assert.equal(f.lookupCalls.length, 3);
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
});

test('one token or order never credits twice across concurrent requests and restarts', async t => {
  let finish;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  const f = fixture(t, { async consume() { started(); await wait; } });
  const token = 'receipt-parallel-123';
  await f.receipt(token);
  const first = f.submit(token);
  await ready;
  assert.equal((await f.submit(token)).body.code, 'store-purchase-in-progress');
  await f.receipt('physically-different-token', { uid: 'caio' });
  assert.equal((await f.submit('physically-different-token', 'caio')).body.code, 'store-purchase-invalid');
  finish();
  assert.deepEqual((await first).body, { status: 'granted', credits: 10 });
  f.restart();
  f.cfg.products[0].credits = 50;
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
  assert.equal(f.total(), 10);
  assert.equal(f.total('caio'), 0);
  assert.equal(f.effects.length, 1);
  assert.equal(f.consumeCalls.length, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8').includes(token), false);
});

test('durable intent repairs lost consume confirmation after restart without adding credit', async t => {
  const token = 'receipt-sent-then-timeout';
  const f = fixture(t, { consume({ markConsumed }) { markConsumed(token); throw new Error('uncertain fixture response'); } });
  await f.receipt(token);
  assert.equal((await f.submit(token)).status, 503);
  assert.equal(f.total(), 10);
  assert.equal(f.consumeCalls.length, 1);
  f.restart();
  const reconciled = await f.retry();
  assert.deepEqual(reconciled, { attempted: 1, failed: 0 });
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
  assert.equal(f.total(), 10);
  assert.equal(f.consumeCalls.length, 1);
  assert.equal(f.effects.length, 1);
});

test('only authenticated notifications for this subscription and package can permanently revoke a single purchase', async t => {
  const f = fixture(t);
  const token = 'receipt-void-123';
  const order = (await f.receipt(token)).orderId;
  await f.submit(token);
  assert.equal((await f.voided(token, order, { authorization: 'Bearer forged.token.body' })).status, 401);
  assert.equal((await f.voided(token, order, { subscription: 'projects/test-fixture/subscriptions/other' })).status, 400);
  assert.equal((await f.rtdn({ packageName: 'com.example.foreign', voidedPurchaseNotification: {
    purchaseToken: token, orderId: order, productType: 2, refundType: 1 } })).status, 200);
  assert.equal(f.total(), 10);
  f.setWalletFailure(true);
  assert.equal((await f.voided(token, order, { id: 'recorded-revocation' })).status, 503);
  f.setWalletFailure(false);
  f.restart();
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
  assert.equal((await f.voided(token, order, { id: 'recorded-revocation' })).status, 200);
  assert.deepEqual((await f.submit(token)).body, { status: 'revoked' });
  assert.equal(f.total(), 0);
  assert.equal(f.effects.length, 2);
});

test('a void before client delivery and canonical refundable quantity zero cannot create credit', async t => {
  const f = fixture(t);
  const first = 'receipt-refund-first';
  const order = (await f.receipt(first)).orderId;
  assert.equal((await f.voided(first, order)).status, 200);
  assert.equal((await f.submit(first)).body.code, 'store-purchase-invalid');
  await f.receipt('receipt-zero-left', { remaining: 0, orderId: 'GPA.1-2-3-7' });
  assert.deepEqual((await f.submit('receipt-zero-left')).body, { status: 'revoked' });
  assert.equal(f.effects.length, 0);
  assert.equal(f.consumeCalls.length, 0);
});

test('deleting a BudBoost account removes the associated journal identity and keeps the receipt unusable', async t => {
  const f = fixture(t);
  const token = 'receipt-account-deleted';
  await f.receipt(token);
  await f.submit(token);
  f.users.delete('ana');
  f.remove('ana');
  f.restart();
  assert.equal((await f.submit(token)).status, 404);
  f.users.add('ana');
  assert.equal((await f.submit(token)).body.code, 'store-purchase-invalid');
  assert.equal(f.consumeCalls.length, 1);
});

test('the actual Buddy wallet grants a Play recarga once and keeps already spent credits after refund', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'google-store-wallet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const readSession = req => ({ id: req.uid });
  const json = (res, status, body) => Object.assign(res, { status, body });
  const buddy = createBuddyRoutes({ dir, secret: 'buddy-fixture-wallet-secret', enabled: true, now: () => NOW, readSession, json,
    readBody: async req => req.body, requireAdmin: req => req.uid === 'admin' ? readSession(req) : null,
    userById: uid => ['ana', 'admin'].includes(uid) ? { id: uid } : null,
    answer: async () => ({ ok: true, answer: 'Resposta simulada.', sources: [] }) });
  async function account(route, uid = 'ana', body) {
    const res = {};
    await buddy.routes[route]({ uid, body, url: route.split(' ')[1] }, res);
    return res;
  }
  await account('POST /api/admin/buddy/access', 'admin', { userId: 'ana', plan: 'buddy', credits: 0 });
  await account('POST /api/buddy/consent', 'ana', { accepted: true, version: 1 });
  const f = fixture(t, { wallet: buddy.wallet });
  const token = 'receipt-real-wallet-fixture';
  const purchase = await f.receipt(token);
  await f.submit(token);
  assert.equal((await account('GET /api/buddy')).body.credits, 10);
  const requestId = `${NOW}-${randomUUID()}`;
  const question = 'Como começar a caminhar?';
  assert.equal((await account('POST /api/buddy/chat', 'ana', { requestId, question })).body.credits, 9);
  await f.submit(token);
  assert.equal((await account('GET /api/buddy')).body.credits, 9);
  await f.voided(token, purchase.orderId);
  assert.equal((await account('GET /api/buddy')).body.credits, 0);
  const replay = await account('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.credits, 0);
  assert.equal((await account('GET /api/buddy')).body.history.length, 1);
});
