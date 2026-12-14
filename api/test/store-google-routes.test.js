import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createGooglePlayPublisher, PlayProviderError } from '../billing/store-google-provider.js';
import { createGooglePlayBilling } from '../billing/store-google-routes.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';
import { deriveKey, open, seal } from '../integrations/crypto.js';

const BASE = '/api/billing/store/google-play';
const PACKAGE = 'com.example.playtest';
const PRODUCT = 'fixture_pack';
const PACKAGE_SUBSCRIPTION = 'projects/test-fixture/subscriptions/play-notices';
const ACKNOWLEDGED = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
const NEW = 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';
const CONSUMED = 'CONSUMPTION_STATE_CONSUMED';
const NOW = Date.parse('2026-02-28T13:00:00Z');
const SECRET = 'mock-journal-secret-long';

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
  let time = NOW;
  let failWallet = false;
  let nextNotice = 0;
  const provider = {
    packageName: PACKAGE,
    async lookupPurchase(token) {
      lookupCalls.push(token);
      const receipt = verified.get(token);
      return options.lookup ? options.lookup(token, receipt) : receipt;
    },
    async consumePurchase(product, token) {
      consumeCalls.push([product, token]);
      if (options.consume) await options.consume({ token, calls: consumeCalls.length, markConsumed });
      markConsumed(token);
    },
    ...(options.listVoidedPurchases ? { listVoidedPurchases: options.listVoidedPurchases } : {}),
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
  const construct = (sales = cfg) => createGooglePlayBilling({ cfg: sales, recoveryPackageName: PACKAGE,
    file, secret: SECRET, provider: options.provider ?? provider,
    now: () => time, wallet: options.wallet || wallet,
    readSession: req => users.has(req.uid) && (!options.sessionAllowed || options.sessionAllowed(req.uid)) ? { id: req.uid } : null,
    readBody: async req => req.body,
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
    construct, restart: sales => { current = construct(sales); }, retry: () => current.retryUnfinished(), remove: uid => current.removeUser(uid),
    advanceTime: ms => { time += ms; },
    saved: () => JSON.parse(open(deriveKey(`budboost-play-checkout:${SECRET}`), fs.readFileSync(file, 'utf8'),
      `budboost-play-checkout:v1:${PACKAGE}`)),
    setWalletFailure: value => { failWallet = value; } };
}

test('feature-off registers no routes and the pilot requires an authenticated notification channel', t => {
  assert.deepEqual(createGooglePlayBilling({ cfg: null }).routes, {});
  const f = fixture(t);
  assert.throws(() => createGooglePlayBilling({ cfg: f.cfg, secret: 'mock-journal-secret-long',
    provider: { packageName: PACKAGE, lookupPurchase() {}, consumePurchase() {} } }), /revocation channel/);
});

test('the paused startup sweep can revoke a recorded purchase without granting or consuming it first', async t => {
  const f = fixture(t);
  const token = 'receipt-paused-settlement';
  const paid = await f.receipt(token);
  f.setWalletFailure(true);
  assert.equal((await f.submit(token)).status, 503);
  assert.equal(f.saved().purchases[0].status, 'settling');

  f.setWalletFailure(false);
  f.restart(null);
  assert.equal((await f.submit(token)).status, 404);
  await f.retry();
  assert.equal(f.total(), 0);
  assert.equal(f.saved().purchases[0].status, 'settling');
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.consumeCalls, []);

  f.verified.set(token, { ...paid, purchaseStateContext: { purchaseState: 'CANCELLED' } });
  await f.retry();
  assert.equal(f.saved().purchases[0].status, 'revoked');
  assert.equal(f.total(), 0);
  assert.deepEqual(f.effects.map(effect => effect.active), [false]);
  assert.deepEqual(f.consumeCalls, []);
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

test('a Google lookup that first returns 404 is recoverable and the verified recarga is delivered once', async t => {
  const token = 'receipt-lookup-delayed';
  const lookupPath = `/androidpublisher/v3/applications/${PACKAGE}/purchases/productsv2/tokens/${token}`;
  const consumePath = `/androidpublisher/v3/applications/${PACKAGE}/purchases/products/${PRODUCT}/tokens/${token}:consume`;
  const requests = [];
  let canonical;
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => 'fixture-access',
    async fetchImpl(url, { method }) {
      requests.push([method, new URL(url).pathname]);
      if (method === 'POST') {
        const line = canonical.productLineItem[0];
        canonical = { ...canonical, acknowledgementState: ACKNOWLEDGED, productLineItem: [
          { ...line, productOfferDetails: { ...line.productOfferDetails, consumptionState: CONSUMED } },
        ] };
        return new Response(null, { status: 204 });
      }
      return canonical ? Response.json(canonical) : new Response('upstream fixture', { status: 404 });
    },
  });
  const f = fixture(t, { provider });

  assert.deepEqual(await f.submit(token), { status: 503, body: {
    code: 'store-provider-unavailable', error: 'store-provider-unavailable',
  } });
  assert.deepEqual(requests, [['GET', lookupPath]]);
  assert.equal(f.total(), 0);
  assert.equal(fs.existsSync(f.file), false);

  canonical = await f.receipt(token);
  const granted = { status: 200, body: { status: 'granted', credits: 10 } };
  assert.deepEqual(await f.submit(token), granted);
  f.restart();
  assert.deepEqual(await f.submit(token), granted);
  assert.equal(f.total(), 10);
  assert.equal(f.effects.length, 1);
  assert.deepEqual(requests, [['GET', lookupPath], ['GET', lookupPath], ['POST', consumePath], ['GET', lookupPath]]);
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

for (const replacement of [{ productId: PRODUCT, credits: 25 }, { productId: 'replacement_pack', credits: 25 }]) {
  test(`restart restores the original pending grant with catalog product ${replacement.productId}`, async t => {
    const f = fixture(t);
    const token = 'receipt-pending-catalog-change';
    const pending = await f.receipt(token, { state: 'PENDING', orderId: undefined, purchaseCompletionTime: undefined });
    assert.deepEqual(await f.submit(token), { status: 202, body: { status: 'pending' } });
    assert.equal(f.saved().purchases[0].status, 'pending');
    assert.equal(f.saved().purchases[0].credits, 10);
    assert.equal(fs.readFileSync(f.file, 'utf8').includes(token), false);
    assert.equal(f.total(), 0);

    f.restart({ ...f.cfg, products: [replacement] });
    f.verified.delete(token);
    assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
    assert.equal(f.total(), 0);
    assert.deepEqual(f.consumeCalls, []);
    f.verified.set(token, { ...pending, orderId: 'GPA.1-2-3-4', purchaseStateContext: { purchaseState: 'PURCHASED' },
      purchaseCompletionTime: '2026-02-28T12:30:00Z' });
    assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
    assert.equal(f.total(), 10);
    assert.deepEqual(f.consumeCalls, [[PRODUCT, token]]);
    assert.equal(f.saved().purchases[0].token, undefined);
    assert.equal(f.saved().purchases[0].status, 'granted');

    const purchased = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 1, purchaseToken: token } };
    assert.equal((await f.rtdn(purchased)).status, 200);
    assert.deepEqual(await f.submit(token), { status: 200, body: { status: 'granted', credits: 10 } });
    assert.equal(f.effects.length, 1);
    assert.equal(f.consumeCalls.length, 1);
  });
}

for (const { label, accounts } of [{ label: 'the pilot is paused' }, { label: 'the account is outside the pilot', accounts: new Set(['caio']) }]) {
  test(`a pending purchase is revoked without delivery when ${label}`, async t => {
    const f = fixture(t);
    const token = 'receipt-pending-without-delivery';
    const pending = await f.receipt(token, { state: 'PENDING', purchaseCompletionTime: undefined });
    assert.equal((await f.submit(token)).status, 202);
    f.restart(accounts ? { ...f.cfg, accounts } : null);
    f.verified.set(token, { ...pending, purchaseStateContext: { purchaseState: 'PURCHASED' },
      purchaseCompletionTime: '2026-02-28T12:30:00Z' });
    assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
    assert.equal((await f.submit(token)).status, 404);
    assert.equal(f.saved().purchases[0].status, 'pending');
    const purchased = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 1, purchaseToken: token } };
    assert.equal((await f.rtdn(purchased)).status, 503);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.consumeCalls, []);

    f.verified.set(token, { ...pending, purchaseStateContext: { purchaseState: 'CANCELLED' } });
    const cancellation = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
    assert.equal((await f.rtdn(cancellation)).status, 200);
    assert.equal(f.saved().purchases[0].status, 'revoked');
    assert.equal(f.saved().purchases[0].token, undefined);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.consumeCalls, []);
  });
}

test('a pending record cannot attest that an externally consumed payment was already delivered', async t => {
  const f = fixture(t);
  const token = 'receipt-pending-another-consumer';
  await f.receipt(token, { state: 'PENDING', purchaseCompletionTime: undefined });
  assert.equal((await f.submit(token)).status, 202);
  f.restart();
  await f.receipt(token, { consumption: CONSUMED });
  assert.equal((await f.submit(token)).status, 400);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.consumeCalls, []);
});

for (const confirmedState of ['CANCELLED', 'PURCHASED with no refundable units']) {
  test(`the same one-time cancellation revokes a grant after restart when the lookup confirms ${confirmedState}`, async t => {
    const f = fixture(t);
    const token = 'receipt-cancelled-after-grant';
    await f.receipt(token);
    assert.equal((await f.submit(token)).body.status, 'granted');
    const notice = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
    const delivery = { id: 'cancel-before-canonical-state' };

    assert.deepEqual(await f.rtdn(notice, delivery), { status: 503, body: {
      code: 'store-provider-unavailable', error: 'store-provider-unavailable',
    } });
    assert.equal(f.total(), 10);
    assert.equal(f.consumeCalls.length, 1);
    assert.equal(f.saved().notices.includes(delivery.id), false);

    f.restart();
    assert.equal((await f.submit(token)).status, 503);
    assert.equal(f.total(), 10, 'an earlier grant stays active until Publisher confirms its revocation');
    assert.deepEqual(f.effects.map(effect => effect.active), [true]);
    const current = f.verified.get(token);
    if (confirmedState === 'CANCELLED') current.purchaseStateContext.purchaseState = confirmedState;
    else current.productLineItem[0].productOfferDetails.refundableQuantity = 0;

    assert.deepEqual(await f.rtdn(notice, delivery), { status: 200, body: { ok: true } });
    assert.equal(f.total(), 0);
    assert.deepEqual(f.effects.map(effect => effect.active), [true, false]);
    assert.equal(f.consumeCalls.length, 1);
    assert.equal(f.saved().notices.includes(delivery.id), true);

    f.restart();
    const lookups = f.lookupCalls.length;
    assert.equal((await f.rtdn(notice, delivery)).status, 200);
    assert.equal(f.lookupCalls.length, lookups);
    assert.deepEqual((await f.submit(token)).body, { status: 'revoked' });
    assert.equal(f.effects.length, 2);
  });
}

test('a granted cancellation settles after a paused restart without another notification', async t => {
  const f = fixture(t);
  const token = 'receipt-cancelled-reconciled-in-pause';
  await f.receipt(token);
  assert.equal((await f.submit(token)).body.status, 'granted');
  assert.equal(f.saved().purchases[0].token, undefined);
  const paid = f.verified.get(token);
  const cancellation = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
  const delivery = { id: 'cancel-confirmation-delayed' };
  assert.equal((await f.rtdn(cancellation, { authorization: 'Bearer rejected.notice' })).status, 401);
  assert.equal(f.saved().purchases[0].token, undefined);

  f.verified.delete(token);
  assert.equal((await f.rtdn(cancellation, delivery)).status, 503);
  assert.equal(f.saved().purchases[0].cancellationPending, true);
  assert.equal(f.saved().purchases[0].token, token);
  assert.equal(fs.readFileSync(f.file, 'utf8').includes(token), false);
  assert.equal(f.saved().notices.includes(delivery.id), false);

  f.restart(null);
  assert.equal((await f.submit(token)).status, 404);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 }, 'a missing purchase is not confirmation');
  assert.equal(f.total(), 10);
  f.verified.set(token, paid);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 }, 'a stale paid purchase is not confirmation');
  assert.equal(f.total(), 10);
  const cancelled = { ...paid, purchaseStateContext: { purchaseState: 'CANCELLED' } };
  for (const mismatch of [
    { obfuscatedExternalAccountId: 'wrong-owner-on-cancelled-purchase' },
    { orderId: 'GPA.1-2-3-9' },
    { packageName: 'com.example.foreign' },
    { testPurchaseContext: undefined },
    { productLineItem: [{ productId: 'other_fixture_pack' }] },
  ]) {
    f.verified.set(token, { ...cancelled, ...mismatch });
    assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
    assert.equal(f.total(), 10);
  }

  f.verified.set(token, cancelled);
  f.setWalletFailure(true);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
  const [confirmed] = f.saved().purchases;
  assert.equal(confirmed.revocationPending, true);
  assert.equal(confirmed.token, undefined);
  assert.equal(confirmed.cancellationPending, undefined);
  f.setWalletFailure(false);
  f.restart(null);
  const lookups = f.lookupCalls.length;
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
  assert.equal(f.total(), 0);
  assert.deepEqual(await f.retry(), { attempted: 0, failed: 0 });
  assert.equal((await f.rtdn(cancellation, delivery)).status, 200);
  assert.equal((await f.rtdn(cancellation, delivery)).status, 200);
  assert.equal(f.lookupCalls.length, lookups);
  assert.equal(f.consumeCalls.length, 1);
  assert.deepEqual(f.effects.map(effect => effect.active), [true, false]);
});

test('a legacy granted cancellation recovers its missing lookup token from the retried notice', async t => {
  const f = fixture(t);
  const token = 'receipt-legacy-cancelled-on-retry';
  await f.receipt(token);
  await f.submit(token);
  const legacy = f.saved();
  legacy.purchases[0].cancellationPending = true;
  assert.equal(legacy.purchases[0].token, undefined);
  fs.writeFileSync(f.file, seal(deriveKey(`budboost-play-checkout:${SECRET}`), JSON.stringify(legacy),
    `budboost-play-checkout:v1:${PACKAGE}`));

  f.restart(null);
  assert.deepEqual(await f.retry(), { attempted: 0, failed: 0 });
  assert.equal(f.total(), 10);
  const notice = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
  assert.equal((await f.rtdn(notice)).status, 503);
  assert.equal(f.saved().purchases[0].token, token);
  f.verified.get(token).productLineItem[0].productOfferDetails.refundableQuantity = 0;
  f.restart(null);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
  assert.equal(f.total(), 0);
  assert.equal(f.saved().purchases[0].token, undefined);
  assert.equal(f.consumeCalls.length, 1);
});

test('a one-time cancellation waits for a pending or unprocessed payment to become revoked without delivering it', async t => {
  const f = fixture(t);
  const token = 'receipt-cancelled-before-delivery';
  const pending = await f.receipt(token, { state: 'PENDING', purchaseCompletionTime: undefined });
  const cancelled = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
  const delivery = { id: 'pending-cancellation' };

  assert.equal((await f.rtdn(cancelled, delivery)).status, 503);
  const [awaiting] = f.saved().purchases;
  assert.equal(awaiting.cancellationPending, true);
  assert.equal(awaiting.token, token);
  assert.equal(awaiting.credits, undefined);
  assert.deepEqual(await f.submit(token), { status: 202, body: { status: 'pending' } });
  const paid = { ...pending, purchaseStateContext: { purchaseState: 'PURCHASED' }, purchaseCompletionTime: '2026-02-28T12:30:00Z' };
  f.verified.set(token, paid);
  assert.equal((await f.rtdn(cancelled, delivery)).status, 503);
  f.restart();
  assert.equal((await f.submit(token)).status, 503, 'a stale paid response cannot bypass the cancellation from the app');
  assert.equal((await f.submit(token, 'caio')).body.code, 'store-purchase-invalid');
  const purchased = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 1, purchaseToken: token } };
  assert.equal((await f.rtdn(purchased)).status, 503, 'a purchase notice cannot bypass an earlier cancellation');
  assert.equal(f.total(), 0);
  assert.equal(f.consumeCalls.length, 0);

  f.restart(null);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
  assert.equal(f.saved().purchases[0].status, 'cancelling');
  f.verified.set(token, { ...pending, purchaseStateContext: { purchaseState: 'CANCELLED' } });
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 0 });
  assert.equal(f.saved().purchases[0].status, 'revoked');
  assert.equal(f.saved().purchases[0].token, undefined);
  assert.equal(f.saved().notices.includes(delivery.id), false);
  f.restart();
  f.verified.set(token, paid);
  assert.equal((await f.rtdn(purchased)).status, 200);
  assert.deepEqual((await f.submit(token)).body, { status: 'revoked' });
  assert.equal(f.consumeCalls.length, 0);
  assert.deepEqual(f.effects, []);
});

test('a cancellation without a verified matching receipt cannot block a later legitimate delivery', async t => {
  const f = fixture(t);
  const token = 'receipt-cancellation-unverified';
  const cancellation = sku => ({ oneTimeProductNotification: { sku, notificationType: 2, purchaseToken: token } });
  assert.equal((await f.rtdn(cancellation(PRODUCT))).status, 503, 'Publisher has not confirmed this token');
  await f.receipt(token);
  const otherProduct = 'other_fixture_pack';
  f.cfg.products.push({ productId: otherProduct, credits: 20 });
  assert.equal((await f.rtdn(cancellation(otherProduct))).status, 503, 'Publisher confirms the token for a different product');
  f.restart();
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
  assert.equal(f.total(), 10);
  assert.equal(f.consumeCalls.length, 1);
});

test('a linked cancellation survives lookup failure and blocks stale paid recovery after restart', async t => {
  const f = fixture(t);
  const token = 'receipt-cancelled-during-wallet-failure';
  const paid = await f.receipt(token);
  f.setWalletFailure(true);
  assert.equal((await f.submit(token)).status, 503);
  assert.equal(f.saved().purchases[0].status, 'settling');

  f.verified.delete(token);
  const cancelled = sku => ({ oneTimeProductNotification: { sku, notificationType: 2, purchaseToken: token } });
  const delivery = { id: 'cancel-without-lookup' };
  assert.equal((await f.rtdn(cancelled('other_fixture_pack'))).status, 200);
  assert.equal(f.saved().purchases[0].cancellationPending, undefined);
  assert.equal((await f.rtdn(cancelled(PRODUCT), delivery)).status, 503);
  assert.equal(f.saved().purchases[0].cancellationPending, true);
  assert.equal(f.saved().notices.includes(delivery.id), false);

  f.restart();
  f.verified.set(token, paid);
  f.setWalletFailure(false);
  assert.deepEqual(await f.retry(), { attempted: 1, failed: 1 });
  assert.equal((await f.submit(token)).status, 503);
  assert.equal(f.total(), 0);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.consumeCalls, []);
  assert.equal(f.saved().notices.includes(delivery.id), false);

  f.verified.set(token, { ...paid, purchaseStateContext: { purchaseState: 'CANCELLED' } });
  assert.equal((await f.rtdn(cancelled(PRODUCT), delivery)).status, 200);
  assert.equal(f.saved().notices.includes(delivery.id), true);
  assert.deepEqual((await f.submit(token)).body, { status: 'revoked' });
  assert.equal(f.total(), 0);
  assert.deepEqual(f.effects.map(effect => effect.active), [false]);
  assert.deepEqual(f.consumeCalls, []);
});

test('cancellation leaves an in-progress grant untouched until the same account and order are canonically revoked', async t => {
  const f = fixture(t, { consume() { throw new Error('uncertain consume response'); } });
  const token = 'receipt-cancelled-during-consumption';
  const original = await f.receipt(token);
  assert.equal((await f.submit(token)).status, 503);
  const notice = { oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } };
  const delivery = { id: 'settling-cancellation' };
  assert.equal((await f.rtdn(notice, delivery)).status, 503);
  await f.receipt(token, { uid: 'caio', state: 'CANCELLED' });
  assert.equal((await f.rtdn(notice, delivery)).status, 503);
  await f.receipt(token, { state: 'CANCELLED', orderId: 'GPA.1-2-3-9' });
  assert.equal((await f.rtdn(notice, delivery)).status, 503);
  assert.equal(f.saved().notices.includes(delivery.id), false);
  assert.equal(f.total(), 10);

  f.verified.set(token, { ...original, purchaseStateContext: { purchaseState: 'CANCELLED' } });
  assert.equal((await f.rtdn(notice, delivery)).status, 200);
  assert.equal(f.total(), 0);
  assert.equal(f.total('caio'), 0);
  assert.equal(f.consumeCalls.length, 1);
  assert.deepEqual(f.effects.map(effect => effect.active), [true, false]);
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

test('a settled Play replay accepts only transient lookup failures and exact prior attribution', async t => {
  let lookupFailure;
  const f = fixture(t, { lookup(_token, receipt) {
    if (lookupFailure) throw lookupFailure;
    return receipt;
  } });
  const token = 'receipt-closed-then-publisher-unavailable';
  const canonical = await f.receipt(token);
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
  const settled = f.saved();
  assert.equal(settled.purchases[0].status, 'granted');
  assert.equal(Object.hasOwn(settled.purchases[0], 'token'), false);

  f.restart();
  lookupFailure = new PlayProviderError('store-provider-unavailable', 503);
  assert.deepEqual((await f.submit(token)).body, { status: 'granted', credits: 10 });
  assert.equal((await f.submit(token, 'caio')).status, 400);
  assert.equal((await f.submit(token, 'dora')).status, 404);
  assert.equal((await f.submit(token, 'ana', 'wrong_pack')).status, 400);
  assert.equal((await f.submit('different-unbound-receipt')).status, 503);
  for (const status of [401, 403, 404, 410]) {
    lookupFailure = new PlayProviderError('store-provider-rejected', status);
    assert.equal((await f.submit(token)).status, 503);
  }
  lookupFailure = new PlayProviderError('store-provider-auth-unavailable', 503);
  assert.equal((await f.submit(token)).status, 503);
  lookupFailure = new PlayProviderError('store-provider-invalid-response', 502);
  assert.equal((await f.submit(token)).status, 503);

  lookupFailure = null;
  f.verified.set(token, null);
  assert.equal((await f.submit(token)).status, 503, 'a gone receipt is not treated as a transient error');
  f.verified.set(token, { ...canonical, testPurchaseContext: undefined });
  assert.equal((await f.submit(token)).status, 400);
  f.verified.set(token, { ...canonical, orderId: 'GPA.another-order' });
  assert.equal((await f.submit(token)).status, 400);
  assert.deepEqual(f.saved(), settled);
  assert.equal(f.total(), 10);
  assert.equal(f.consumeCalls.length, 1);
  assert.equal(f.effects.length, 1);
});

test('an unfinished Play payment cannot recover a grant solely from a lookup outage', async t => {
  let unavailable;
  const f = fixture(t, { lookup(_token, receipt) {
    if (unavailable) throw new PlayProviderError('store-provider-rejected', 503);
    return receipt;
  } });
  const token = 'receipt-not-settled-wallet-failed';
  await f.receipt(token);
  f.setWalletFailure(true);
  assert.equal((await f.submit(token)).status, 503);
  f.restart();
  unavailable = true;
  assert.equal((await f.submit(token)).status, 503);
  assert.equal(f.saved().purchases[0].status, 'settling');
  assert.equal(f.total(), 0);
  assert.equal(f.consumeCalls.length, 0);
});

for (const change of ['cancellation', 'refund', 'account deletion', 'session revocation']) {
  test(`a delayed settled Play replay respects concurrent ${change}`, async t => {
    let beginLookup, releaseLookup;
    const lookupStarted = new Promise(resolve => { beginLookup = resolve; });
    const continueLookup = new Promise(resolve => { releaseLookup = resolve; });
    let delayLookup = false;
    let unavailable = false;
    let sessionActive = true;
    const f = fixture(t, { sessionAllowed: () => sessionActive, async lookup(_token, receipt) {
      if (delayLookup) {
        delayLookup = false;
        beginLookup();
        await continueLookup;
      }
      if (unavailable) throw new PlayProviderError('store-provider-rejected', 503);
      return receipt;
    } });
    const token = 'receipt-finalized-before-concurrent-alert';
    const { orderId } = await f.receipt(token);
    assert.equal((await f.submit(token)).status, 200);

    delayLookup = true;
    unavailable = true;
    const replay = f.submit(token);
    await lookupStarted;
    try {
      assert.equal((await f.submit(token)).status, 409);
      if (change === 'cancellation') {
        const result = await f.rtdn({ oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } });
        assert.equal(result.status, 503);
        assert.equal(f.saved().purchases[0].cancellationPending, true);
      } else if (change === 'refund') {
        assert.equal((await f.voided(token, orderId)).status, 200);
        assert.equal(f.saved().purchases[0].status, 'revoked');
      } else if (change === 'account deletion') {
        f.users.delete('ana');
        f.remove('ana');
        assert.equal(f.saved().purchases[0].userId, undefined);
      } else sessionActive = false;
    } finally { releaseLookup(); }
    const response = await replay;
    if (change === 'refund') {
      assert.deepEqual(response.body, { status: 'revoked' });
      assert.equal(f.total(), 0);
    } else {
      assert.equal(response.status, change === 'cancellation' ? 503 : 404);
    }
    assert.equal(f.effects.filter(row => row.active).length, 1);
    assert.equal(f.consumeCalls.length, 1);
  });
}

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

test('a missed Play refund revokes a consumed grant without storing raw tokens or unknown orders', async t => {
  const token = 'receipt-missed-void';
  const orderId = 'GPA.2-2-3-4';
  const untouchedToken = 'receipt-other-credit';
  const untouchedOrder = 'GPA.2-2-3-5';
  const f = fixture(t, { async listVoidedPurchases() {
    return { nextPageToken: null, purchases: [
      { purchaseToken: 'receipt-unattributed', orderId: 'GPA.2-2-3-6' },
      { purchaseToken: token, orderId: untouchedOrder },
      { purchaseToken: untouchedToken, orderId, voidedQuantity: 1 },
      { purchaseToken: token, orderId },
    ] };
  } });
  await f.receipt(token, { orderId });
  await f.receipt(untouchedToken, { orderId: untouchedOrder });
  await f.submit(token);
  await f.submit(untouchedToken);
  assert.equal(f.total(), 20);
  assert.ok(f.saved().purchases.every(row => !Object.hasOwn(row, 'token')));
  f.verified.clear();
  f.restart();

  const { voided } = await f.retry();
  assert.deepEqual([voided.status, voided.matched, voided.skipped], ['completed', 1, 3]);
  assert.equal(f.total(), 10);
  assert.equal(f.saved().purchases.length, 2);
  assert.doesNotMatch(JSON.stringify(f.saved()), /receipt-|GPA\./);
  assert.deepEqual((await f.submit(token)).body, { status: 'revoked' });
  assert.equal((await f.voided(token, orderId)).status, 200);
  assert.equal(f.effects.filter(grant => !grant.active).length, 1);
  assert.equal(f.lookupCalls.length, 2);
  assert.equal(f.consumeCalls.length, 2);
});

test('a failed continuation never advances the journal and restart safely replays successful pages', async t => {
  const calls = [];
  const first = { purchaseToken: 'paginated-consumed-one', orderId: 'GPA.2-2-4-1' };
  const second = { purchaseToken: 'paginated-consumed-two', orderId: 'GPA.2-2-4-2' };
  let failSecond = true;
  const f = fixture(t, { async listVoidedPurchases(query) {
    calls.push(query);
    if (query.pageToken === null) return { purchases: [first], nextPageToken: 'fixture-page-two' };
    assert.equal(query.pageToken, 'fixture-page-two');
    if (failSecond) throw new Error('temporarily unavailable');
    return { purchases: [second], nextPageToken: null };
  } });
  for (const { purchaseToken, orderId } of [first, second]) {
    await f.receipt(purchaseToken, { orderId });
    await f.submit(purchaseToken);
  }
  const failed = await f.retry();
  assert.equal(failed.voided.status, 'retry');
  assert.equal(f.saved().voidedProgress, undefined);
  assert.doesNotMatch(JSON.stringify(f.saved()), /fixture-page-two/);
  assert.equal(f.total(), 10);

  f.restart();
  failSecond = false;
  assert.equal((await f.retry()).voided.status, 'completed');
  assert.deepEqual(calls.map(call => call.pageToken), [null, 'fixture-page-two', null, 'fixture-page-two']);
  assert.equal(calls[0].startMs, calls[2].startMs);
  assert.equal(f.saved().voidedProgress.through, calls[0].endMs);
  assert.equal(f.total(), 0);
  assert.equal(f.effects.filter(grant => !grant.active).length, 2);
});

test('pagination remains bounded and the next windows overlap or mark missing history', async t => {
  const day = 24 * 60 * 60_000;
  const calls = [];
  const f = fixture(t, { async listVoidedPurchases(query) {
    calls.push(query);
    return { purchases: [], nextPageToken: calls.length < 5 ? `page-${calls.length + 1}` : null };
  } });
  assert.equal((await f.retry()).voided.status, 'idle');
  assert.equal(calls.length, 0);
  await f.receipt('receipt-known-checkpoint', { orderId: 'GPA.2-2-5-3' });
  await f.submit('receipt-known-checkpoint');

  const first = await f.retry();
  assert.deepEqual([first.voided.status, first.voided.pages, f.saved().voidedProgress], ['continuing', 4, undefined]);
  assert.equal((await f.retry()).voided.status, 'completed');
  assert.equal(calls[4].pageToken, 'page-5');
  assert.equal(calls[0].endMs, f.saved().voidedProgress.through);
  assert.equal(NOW - calls[0].startMs < 30 * day, true);

  f.advanceTime(day);
  assert.equal((await f.retry()).voided.status, 'completed');
  assert.equal(calls[5].startMs, calls[0].endMs - 60 * 60_000);
  const prior = f.saved().voidedProgress.through;
  assert.equal(f.saved().voidedProgress.gapUntil, null);

  f.advanceTime(31 * day);
  const recovery = await f.retry();
  assert.equal(recovery.voided.status, 'completed');
  assert.equal(recovery.voided.gapUntil, calls[6].startMs);
  assert.ok(recovery.voided.gapUntil > prior);
  assert.deepEqual(f.saved().voidedProgress, { through: recovery.voided.through, gapUntil: recovery.voided.gapUntil });
});

test('void recovery defers when the existing purchase lock is held during consumption', async t => {
  let begin, release;
  const consumeStarted = new Promise(resolve => { begin = resolve; });
  const consumeWait = new Promise(resolve => { release = resolve; });
  const purchaseToken = 'receipt-void-in-flight';
  const orderId = 'GPA.2-2-7-1';
  const f = fixture(t, {
    async consume() { begin(); await consumeWait; },
    async listVoidedPurchases() { return { purchases: [{ purchaseToken, orderId }], nextPageToken: null }; },
  });
  await f.receipt(purchaseToken, { orderId });
  const pending = f.submit(purchaseToken);
  await consumeStarted;
  assert.equal((await f.retry()).voided.status, 'retry');
  assert.equal(f.saved().voidedProgress, undefined);
  release();
  assert.equal((await pending).body.status, 'granted');

  f.advanceTime(60_001);
  assert.equal((await f.retry()).voided.status, 'completed');
  assert.equal(f.total(), 0);
  assert.equal(f.effects.filter(grant => !grant.active).length, 1);
  assert.ok(f.saved().purchases.every(row => !Object.hasOwn(row, 'token')));
});

test('denial from the separate financial-read API leaves purchases and Play notifications available', async t => {
  let polls = 0;
  const f = fixture(t, { async listVoidedPurchases() {
    polls++;
    throw Object.assign(new Error('permission'), { status: 403 });
  } });
  await f.receipt('financial-read-missing', { orderId: 'GPA.2-2-5-1' });
  await f.submit('financial-read-missing');
  assert.equal((await f.retry()).voided.status, 'permission-unavailable');
  assert.equal((await f.retry()).voided.status, 'permission-unavailable');
  assert.equal(polls, 1);
  assert.equal(f.saved().voidedProgress, undefined);
  await f.receipt('financial-read-not-needed', { orderId: 'GPA.2-2-5-2' });
  assert.equal((await f.submit('financial-read-not-needed')).body.status, 'granted');
  assert.equal((await f.voided('financial-read-missing', 'GPA.2-2-5-1')).status, 200);
  assert.equal(f.total(), 10);
});

test('deleting a BudBoost account removes the associated journal identity and keeps the receipt unusable', async t => {
  const f = fixture(t);
  const token = 'receipt-account-deleted';
  await f.receipt(token);
  await f.submit(token);
  assert.equal((await f.rtdn({ oneTimeProductNotification: { sku: PRODUCT, notificationType: 2, purchaseToken: token } })).status, 503);
  assert.equal(f.saved().purchases[0].token, token);
  f.users.delete('ana');
  f.remove('ana');
  f.restart();
  assert.deepEqual(Object.keys(f.saved().purchases[0]).sort(), ['orderKey', 'status', 'tokenKey']);
  assert.deepEqual(await f.retry(), { attempted: 0, failed: 0 });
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
