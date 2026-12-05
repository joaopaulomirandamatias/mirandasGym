import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAsaasSandbox, normalizeAsaasWebhook } from '../billing/asaas.js';
import { buddyTopupConfig } from '../billing/topups-config.js';
import { createBuddyTopups } from '../billing/topups-routes.js';

const origin = 'https://budboost.example';
const fixture = { id: 'fixture', label: 'Pacote Sandbox para teste', credits: 11, amountCents: 765 };
const env = {
  ASAAS_BUDDY_TOPUPS_SANDBOX: '1', ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'ana,caio',
  ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([fixture]),
  ASAAS_SANDBOX_API_KEY: 'fixture-sandbox-only', ASAAS_SANDBOX_WEBHOOK_TOKEN: 'fixture-token-used-only-in-local-tests',
};
const endpoint = ' /api/billing/buddy/topups';
const checkoutId = 'sandbox-checkout-one';
const id = 'pay_sandbox_one';
const at = min => `2026-12-05 11:${String(min).padStart(2, '0')}:00`;

function setup(t) {
  const cfg = buddyTopupConfig(env, origin);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-topups-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'orders.json');
  const s = { calls: [], grants: new Map(), changes: 0, lookup: new Map(), list: [], checkoutHook: null, failAfterGrant: false,
    lookupUnavailable: false,
    now: Date.parse('2026-12-05T12:00:00Z') };
  const provider = createAsaasSandbox({ ...cfg, fetchImpl: async (url, options) => {
    const request = new URL(url);
    assert.equal(request.origin, 'https://api-sandbox.asaas.com');
    assert.equal(options.redirect, 'error');
    const body = options.body ? JSON.parse(options.body) : null;
    s.calls.push({ request, method: options.method, body });
    if (request.pathname === '/v3/checkouts') {
      if (s.checkoutHook) return s.checkoutHook(body);
      return Response.json({ id: checkoutId, link: 'https://www.asaas.com/invalid' });
    }
    if (request.pathname === '/v3/payments') {
      assert.equal(request.searchParams.get('checkoutSession'), checkoutId);
      return Response.json({ hasMore: false, data: s.list });
    }
    if (s.lookupUnavailable) return new Response(null, { status: 503 });
    const row = s.lookup.get(request.pathname.split('/').at(-1));
    return row ? Response.json(row) : new Response(null, { status: 404 });
  } });
  const make = () => createBuddyTopups({
    cfg, file, provider, now: () => s.now,
    readSession: req => req.web && req.userId ? { id: req.userId } : null,
    readBody: async req => req.body || {},
    json: (res, status, body, headers) => Object.assign(res, { status, body, headers }),
    wallet: { setGrant(grant) {
      const key = grant.userId + ':' + grant.orderId;
      if (s.grants.get(key)?.active !== grant.active) s.changes++;
      s.grants.set(key, grant);
      if (s.failAfterGrant) { s.failAfterGrant = false; throw new Error('simulated interruption after wallet write'); }
    } },
  });
  s.reopen = () => { s.api = make(); };
  s.reopen();
  s.call = async (method = 'GET', userId = 'ana', body, web = true) => {
    const res = {};
    await s.api.routes[method + endpoint]({ userId, web, body }, res);
    return res;
  };
  s.begin = (body = { packId: fixture.id }) => s.call('POST', 'ana', body);
  s.status = async () => (await s.call()).body.checkout?.status;
  s.reference = () => s.calls.find(call => call.request.pathname === '/v3/checkouts')?.body.externalReference;
  s.payment = (overrides = {}) => ({ id, value: fixture.amountCents / 100, checkoutSession: checkoutId, billingType: 'CREDIT_CARD',
    status: 'CONFIRMED', ...overrides });
  s.paymentEvent = (type, name, min, overrides = {}) => s.api.handleWebhook(normalizeAsaasWebhook({
    id: name, event: type, dateCreated: at(min), payment: s.payment(overrides),
  }));
  s.checkoutEvent = (type, name, min, overrides = {}) => s.api.handleWebhook(normalizeAsaasWebhook({
    id: name, event: type, dateCreated: at(min), checkout: {
      id: checkoutId, status: 'PAID', chargeTypes: ['DETACHED'], externalReference: s.reference(), ...overrides,
    },
  }));
  return s;
}

test('top-up sandbox config is explicitly enabled with its own HTTPS checkout catalog and allowlist', () => {
  assert.equal(buddyTopupConfig({ ASAAS_PERSONAL_SANDBOX: '1' }, origin), null);
  assert.equal(buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX: '0' }, origin), null);
  assert.throws(() => buddyTopupConfig(env, 'http://budboost.example'));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: '' }, origin));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([fixture, fixture]) }, origin));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([{ ...fixture, amountCents: '1234' }]) }, origin));
  assert.deepEqual(buddyTopupConfig(env, origin).catalog, [fixture]);
  assert.equal(buddyTopupConfig(env, origin).returnUrl, 'https://budboost.example/#/buddy/credits');
});

test('only the approved web account starts an avulso checkout and input cannot set its value', async t => {
  const s = setup(t);
  assert.equal((await s.call('GET', null)).status, 404);
  assert.equal((await s.call('POST', 'unlisted', { packId: fixture.id })).status, 404);
  assert.equal((await s.call('POST', 'ana', { packId: fixture.id }, false)).status, 404);
  assert.equal((await s.begin({ packId: 'fake' })).status, 400);
  assert.deepEqual((await s.call()).body, { mode: 'sandbox', packs: [fixture], canStartCheckout: true, checkout: null });

  const started = await s.begin({ packId: fixture.id, credits: 100_000, amountCents: 1 });
  assert.equal(started.status, 201);
  assert.deepEqual(started.body.checkout, { packId: fixture.id, status: 'ready', url: `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}` });
  assert.deepEqual((await s.call('GET', 'caio')).body.checkout, null);
  const body = s.calls[0].body;
  assert.deepEqual(body.chargeTypes, ['DETACHED']);
  assert.deepEqual(body.billingTypes, ['CREDIT_CARD']);
  assert.deepEqual(body.items, [{ name: fixture.label, description: fixture.label, quantity: 1, value: fixture.amountCents / 100 }]);
  assert.equal(body.installment, undefined);
  assert.equal(body.subscription, undefined);
  assert.equal(body.customerData, undefined);
  assert.match(s.reference(), /^buddy_topup_[a-f0-9-]{36}$/);
  assert.equal(s.grants.size, 0);
  assert.equal((await s.begin()).status, 200);
  assert.equal(s.calls.length, 1);
});

test('an in-flight checkout reservation stops two simultaneous starts', async t => {
  const s = setup(t);
  let created;
  let allowCreate;
  const started = new Promise(resolve => { created = resolve; });
  s.checkoutHook = () => { created(); return new Promise(resolve => { allowCreate = resolve; }); };
  const one = s.begin();
  await started;
  assert.equal(await s.status(), 'creating');
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
  allowCreate(Response.json({ id: checkoutId }));
  assert.equal((await one).status, 201);
  assert.equal(s.calls.length, 1);
});

test('a checkout paid notification is confirmed by a single payment lookup and replays only once', async t => {
  const s = setup(t);
  await s.begin();
  s.list = [s.payment()];
  s.lookup.set(id, s.payment({ status: 'PENDING' }));
  await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_paid', 1));
  assert.equal(await s.status(), 'pending');
  assert.equal(s.grants.size, 0);
  s.now += 30 * 60_000;
  assert.equal((await s.call()).body.canStartCheckout, false);
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');

  s.lookup.set(id, s.payment());
  assert.equal(await s.checkoutEvent('CHECKOUT_PAID', 'evt_paid', 1), true);
  assert.equal(await s.status(), 'paid');
  assert.deepEqual([...s.grants.values()], [{ userId: 'ana', orderId: s.reference(), credits: fixture.credits, active: true }]);
  s.reopen();
  const calls = s.calls.length;
  assert.equal(await s.checkoutEvent('CHECKOUT_PAID', 'evt_paid', 1), true);
  assert.equal(s.calls.length, calls);
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_later', 2);
  assert.equal(s.changes, 1);
  assert.equal(s.calls.filter(call => call.request.pathname === `/v3/payments/${id}`).length, 3);
});

test('a late checkout cancellation cannot undo an independently confirmed payment', async t => {
  const s = setup(t);
  await s.begin();
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_paid', 2);
  await s.checkoutEvent('CHECKOUT_CANCELED', 'evt_cancel', 1, { status: 'CANCELED' });
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
});

test('an older unresolved confirmation takes precedence over a newer checkout link', async t => {
  const s = setup(t);
  await s.begin();
  s.now += 30 * 60_000;
  s.checkoutHook = () => Response.json({ id: 'sandbox-checkout-two' });
  assert.equal((await s.begin()).body.checkout.status, 'ready');

  await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_old_awaiting_lookup', 2));
  const { body } = await s.call();
  assert.equal(body.canStartCheckout, false);
  assert.deepEqual(body.checkout, { packId: fixture.id, status: 'pending' });
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
  assert.equal(s.grants.size, 0);
});

test('only the exact single card charge and amount referenced by the checkout can fund the wallet', async t => {
  for (const [label, mismatch] of Object.entries({
    amount: { value: 7.64 }, card: { billingType: 'PIX' }, subscription: { subscription: 'sub_other' },
    installment: { installment: 'ins_other' }, checkoutId: { checkoutSession: 'elsewhere' },
    reference: { externalReference: 'different-order' }, invalidReference: { externalReference: ' bad ref ' },
  })) {
    await t.test(label, async t => {
      const s = setup(t);
      await s.begin();
      s.lookup.set(id, s.payment(mismatch));
      await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_payment', 2);
      assert.equal(s.grants.size, 0);
      assert.notEqual(await s.status(), 'paid');
    });
  }
});

test('does not arbitrarily select between two payments with the same checkout', async t => {
  const s = setup(t);
  await s.begin();
  s.list = [s.payment(), s.payment({ id: 'pay_sandbox_two' })];
  await s.checkoutEvent('CHECKOUT_PAID', 'evt_charge_conflict', 1);
  s.lookup.set(id, s.payment());
  // A single later payment event cannot settle an already known ambiguity.
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_one_of_two', 2);
  s.now += 30 * 60_000;
  assert.equal(s.grants.size, 0);
  assert.equal(await s.status(), 'review');
  assert.equal((await s.call()).body.canStartCheckout, false);
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
});

test('a verified refund received first makes an inactive grant and cannot be undone by a stale paid snapshot', async t => {
  const s = setup(t);
  await s.begin();
  s.lookup.set(id, s.payment({ refunds: [{ value: 2, status: 'DONE' }] }));
  await s.paymentEvent('PAYMENT_PARTIALLY_REFUNDED', 'evt_refund', 5);
  assert.equal(await s.status(), 'refunded');
  assert.deepEqual([...s.grants.values()], [{ userId: 'ana', orderId: s.reference(), credits: fixture.credits, active: false }]);

  s.lookup.set(id, s.payment({ deleted: true }));
  await s.paymentEvent('PAYMENT_DELETED', 'evt_removed', 6);
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_earlier', 2);
  assert.equal(await s.status(), 'refunded');
  assert.equal(s.changes, 1);
});

test('chargeback and pending refunds hold credits until an authoritative clean payment is restored', async t => {
  const s = setup(t);
  await s.begin();
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_confirmed', 1);
  assert.equal(s.changes, 1);
  s.failAfterGrant = true;
  await assert.rejects(s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_chargeback', 4));
  assert.equal(s.changes, 2);
  assert.equal(await s.status(), 'suspended');
  s.reopen();
  // A stale confirmation must not reactivate the wallet while the provider still reports paid.
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_stale_before_reversal', 3);
  assert.equal(await s.status(), 'suspended');
  assert.equal([...s.grants.values()][0].active, false);
  s.lookup.set(id, s.payment({ status: 'CHARGEBACK_REQUESTED' }));
  await s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_chargeback', 4);
  assert.equal(await s.status(), 'suspended');
  assert.equal([...s.grants.values()][0].active, false);

  s.lookup.set(id, s.payment({ status: 'RECEIVED' }));
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_receipt_out_of_order', 2);
  assert.equal(await s.status(), 'suspended');
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_restored', 7);
  assert.equal(await s.status(), 'paid');
  await s.paymentEvent('PAYMENT_CHARGEBACK_DISPUTE', 'evt_delayed_dispute', 5);
  assert.equal([...s.grants.values()][0].active, true);

  s.lookup.set(id, s.payment({ refunds: [{ value: 2, status: 'PENDING' }] }));
  await s.paymentEvent('PAYMENT_REFUND_IN_PROGRESS', 'evt_refund_pending', 8);
  assert.equal(await s.status(), 'suspended');
  assert.equal([...s.grants.values()][0].active, false);
  assert.equal(s.changes, 4);
});

test('a final top-up refund holds through a failed lookup, restart and lagging receipts', async t => {
  const s = setup(t);
  await s.begin();
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_confirmed', 1);
  assert.equal([...s.grants.values()][0].active, true);

  const refund = () => s.paymentEvent('PAYMENT_REFUNDED', 'evt_final', 2);
  s.lookupUnavailable = true;
  await assert.rejects(refund(), /confirmation pending/);
  assert.equal([...s.grants.values()][0].active, false);
  s.reopen();
  s.lookupUnavailable = false;
  s.lookup.set(id, s.payment({ status: 'REFUND_IN_PROGRESS', refunds: [{ value: 7.65, status: 'PENDING' }] }));
  await assert.rejects(refund(), /confirmation pending/);
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_receipt_stale', 3);
  assert.equal(await s.status(), 'suspended');
  assert.equal([...s.grants.values()][0].active, false);

  s.lookup.set(id, s.payment({ status: 'REFUNDED', refunds: [{ value: 7.65, status: 'DONE' }] }));
  await refund();
  await refund();
  assert.equal(await s.status(), 'refunded');
  s.reopen();
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_after_refund', 4);
  assert.equal(await s.status(), 'refunded');
  assert.equal(s.changes, 2);
});

test('a create timeout is recovered only when a looked-up payment proves the original reference', async t => {
  const s = setup(t);
  s.checkoutHook = () => { throw new Error('simulated network timeout after creation'); };
  assert.equal((await s.begin()).status, 503);
  assert.equal((await s.begin()).status, 409);
  const externalReference = s.reference();
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_unproven', 2, { externalReference });
  assert.equal(s.changes, 0);
  s.lookup.set(id, s.payment({ externalReference }));
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_proven', 3, { externalReference });
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
});

test('grants survive interrupted acknowledgement without double credit and account removal prevents a late grant', async t => {
  const s = setup(t);
  await s.begin();
  s.lookup.set(id, s.payment());
  s.failAfterGrant = true;
  await assert.rejects(s.paymentEvent('PAYMENT_CONFIRMED', 'evt_interrupt', 4));
  assert.equal(s.changes, 1);
  s.reopen();
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_interrupt', 4);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
  s.api.removeUser('ana');
  assert.equal(await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_late', 5, { externalReference: s.reference() }), true);
  assert.equal(await s.status(), undefined);
  assert.equal(s.changes, 1);
});
