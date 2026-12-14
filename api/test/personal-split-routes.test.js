import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAsaasSandbox, normalizeAsaasWebhook } from '../billing/asaas.js';
import { createAsaasInbox } from '../billing/asaas-inbox.js';
import { personalSplitConfig, personalSplitRecoveryConfig } from '../billing/personal-split-config.js';
import { createPersonalSplitRoutes } from '../billing/personal-split-routes.js';
import { createPersonalBilling } from '../billing/routes.js';

const BASE = '/api/billing/personal-split';
const learner = 'learner-fixture';
const trainer = 'trainer-fixture';
const other = 'unrelated-fixture';
const issuer = '00000000-0000-4000-8000-000000000001';
const recipient = '00000000-0000-4000-8000-000000000002';
const splitId = '00000000-0000-4000-8000-000000000003';
const checkoutId = 'check_fixture';
const subscriptionId = 'sub_fixture';
const customerId = 'cus_fixture';
const orderOffer = { id: 'mensal', label: 'Acompanhamento mensal', trainerId: trainer, learnerId: learner,
  walletId: recipient, customerId, percentualValue: 50, amountCents: 10000 };
const env = { ASAAS_PERSONAL_SPLIT_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'sandbox-fixture-key',
  ASAAS_SANDBOX_WEBHOOK_TOKEN: 'sandbox-fixture-token-for-unit-tests',
  ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
  ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify([orderOffer]) };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-split-routes-'));
  const ordersFile = path.join(directory, 'orders');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cfg = personalSplitConfig(env, 'https://budboost.example');
  const requests = [];
  const payments = new Map();
  const missingUsers = new Set();
  let paidSplit = null;
  let now = Date.parse('2027-01-20T12:00:00Z');
  let activeLink = 'grant_fixture';
  let splitTemplate = [{ walletId: recipient, percentualValue: 50 }];
  let customer = customerId;
  let credit = null;
  let subscriptionStatus = 'ACTIVE';
  let subscriptionDeleted = false;
  let subscriptionReference;
  let eventNo = 0;
  let orderId;
  let cancelFails = false;
  let checkoutCancel = () => Response.json({ id: checkoutId, status: 'CANCELED' });
  let lookupUnavailable = false;
  let listingUnavailable = false;
  let paymentSummaries;
  const provider = createAsaasSandbox({ ...cfg, now: () => now, fetchImpl: async (url, { method, body }) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api-sandbox.asaas.com');
    const pathname = target.pathname.replace(/^\/v3/, '');
    requests.push({ method, pathname, body: body && JSON.parse(body), query: target.searchParams });
    if (pathname === '/wallets/' && method === 'GET') return Response.json({ data: [{ id: issuer }], hasMore: false });
    if (pathname === '/checkouts' && method === 'POST') {
      orderId = JSON.parse(body).externalReference;
      if (credit) await credit();
      return Response.json({ id: checkoutId });
    }
    if (pathname === '/payments' && method === 'GET') return listingUnavailable ? new Response('', { status: 503 }) : Response.json({
      data: (paymentSummaries ?? [...payments.values()]).filter(item => item.checkoutSession === target.searchParams.get('checkoutSession')),
      hasMore: false,
    });
    if (pathname === '/payments/splits/paid/' + splitId && method === 'GET') {
      return paidSplit ? Response.json(paidSplit) : new Response('', { status: 404 });
    }
    if (pathname.startsWith('/payments/') && method === 'GET') {
      if (lookupUnavailable) return new Response('', { status: 503 });
      const value = payments.get(pathname.split('/').at(-1));
      return value ? Response.json(value) : new Response('', { status: 404 });
    }
    if (pathname === '/subscriptions/' + subscriptionId && method === 'GET') {
      if (!subscriptionStatus) return new Response(null, { status: 404 });
      return Response.json({ id: subscriptionId, status: subscriptionStatus, customer,
        externalReference: subscriptionReference === undefined ? orderId : subscriptionReference,
        cycle: 'MONTHLY', billingType: 'CREDIT_CARD', value: 100, split: splitTemplate, deleted: subscriptionDeleted });
    }
    if (pathname === '/subscriptions/' + subscriptionId && method === 'DELETE') return cancelFails
      ? new Response('', { status: 503 }) : Response.json({ id: subscriptionId, deleted: true });
    if (pathname === '/checkouts/' + checkoutId + '/cancel' && method === 'POST') {
      return checkoutCancel();
    }
    assert.fail('Unexpected Sandbox request in fixture');
  } });
  let app;
  function restart(offers, { providerAvailable = true } = {}) {
    app?.stop();
    let active = cfg;
    if (offers) active = offers.length ? personalSplitConfig({ ...env, ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify(offers) },
      'https://budboost.example') : null;
    app = createPersonalSplitRoutes({ cfg: active, recoveryCfg: providerAvailable ? active || cfg : null,
      provider: providerAvailable ? provider : undefined, ordersFile, ledgerFile: path.join(directory, 'ledger'),
      readSession: req => req.uid && !missingUsers.has(req.uid) ? { id: req.uid } : null, readBody: req => req.body,
      json: (_res, status, body) => ({ status, body }), now: () => now,
      userById: uid => missingUsers.has(uid) ? null : { id: uid, name: uid === learner ? 'Aluna de teste' : 'Personal de teste' },
      linkFor: (uid, grantee) => uid === learner && grantee === trainer && !missingUsers.has(uid) && !missingUsers.has(grantee) ? activeLink : null,
    });
  }
  restart();
  t.after(() => app.stop());
  const call = (uid, method = 'GET', suffix = '', body) => app.routes[`${method} ${BASE}${suffix}`]({ uid, body }, {});
  const create = () => call(learner, 'POST', '/checkout', { offerId: orderOffer.id });
  const pay = (id = 'pay_first', extra = {}) => {
    const value = { id, subscription: subscriptionId, customer: customerId, externalReference: orderId,
      billingType: 'CREDIT_CARD', dueDate: '2027-01-20', value: 100, netValue: 96, status: 'RECEIVED',
      checkoutSession: id === 'pay_first' ? checkoutId : null, refunds: null,
      split: [{ id: splitId, walletId: recipient, percentualValue: 50, fixedValue: null, totalValue: 48, status: 'DONE' }], ...extra };
    payments.set(id, value);
    return value;
  };
  const send = (type, body, at = '2027-01-20 09:00:00', id = 'evt_fixture_' + ++eventNo, additionalInfo) =>
    app.handleWebhook(normalizeAsaasWebhook({ id, event: type, dateCreated: at, ...body, additionalInfo }));
  const confirmCheckout = () => send('CHECKOUT_PAID', { checkout: {
    id: checkoutId, externalReference: orderId, status: 'PAID', chargeTypes: ['RECURRENT'],
  } });
  const readOrders = () => JSON.parse(fs.readFileSync(ordersFile, 'utf8'));
  const webhookInbox = { file: path.join(directory, 'inbox.enc'), secret: 'split-inbox-test-fixture', now: () => now };
  const openInbox = () => createAsaasInbox({ ...webhookInbox, process: notice => app.handleWebhook(notice) });
  const postNotice = async (body, token = cfg.webhookToken) => {
    const billing = createPersonalBilling({ provider, webhookInbox, now: () => now,
      handleTopup: notice => app.handleWebhook(notice), readBody: req => req.body,
      json: (_res, status, body) => ({ status, body }) });
    try {
      return await billing.routes['POST /api/billing/asaas/webhook']({ body, headers: { 'asaas-access-token': token } }, {});
    } finally {
      billing.stop();
    }
  };
  return { call, create, pay, send, openInbox, postNotice, confirmCheckout, requests, restart, retryPaymentChecks: () => app.retryPaymentChecks(),
    get orderId() { return orderId; },
    hideUser(uid) { missingUsers.add(uid); return () => missingUsers.delete(uid); },
    revokeLink() { activeLink = null; }, replaceLink() { activeLink = 'grant_new'; },
    setTime(value) { now = Date.parse(value); }, setCheckoutWait(fn) { credit = fn; },
    setPaidSplit(value) { paidSplit = value; }, setCheckoutCancel(fn) { checkoutCancel = fn; },
    savedOrder() { return readOrders().orders.find(order => order.id === orderId); },
    seedLegacyCancellation() {
      const saved = readOrders();
      saved.orders.find(order => order.id === orderId).checkoutCancelSent = true;
      fs.writeFileSync(ordersFile, JSON.stringify(saved));
      restart();
    },
    seedLegacyPaidCheckout() {
      const saved = readOrders();
      delete saved.orders.find(order => order.id === orderId).checkoutPaymentCheck;
      fs.writeFileSync(ordersFile, JSON.stringify(saved));
    },
    seedLegacyPaymentCheck(notice, at) {
      const saved = readOrders();
      const order = saved.orders.find(order => order.id === orderId);
      order.pendingChecks = { ...order.pendingChecks, [notice.payment.id]: { eventId: notice.id, at } };
      fs.writeFileSync(ordersFile, JSON.stringify(saved));
    },
    setTemplate(value) { splitTemplate = value; }, setCustomer(value) { customer = value; },
    setPaymentSummaries(value) { paymentSummaries = value; },
    setSubscriptionReference(value) { subscriptionReference = value; },
    setSubscriptionStatus(value) { subscriptionStatus = value; }, setSubscriptionDeleted() { subscriptionDeleted = true; },
    failCancel(value) { cancelFails = value; },
    failListing(value) { listingUnavailable = value; },
    failLookup(value) { lookupUnavailable = value; } };
}

const paidCheckoutNotice = (f, id) => normalizeAsaasWebhook({ id, event: 'CHECKOUT_PAID',
  dateCreated: '2027-01-20 10:00:00',
  checkout: { id: checkoutId, externalReference: f.orderId, status: 'PAID', chargeTypes: ['RECURRENT'] },
});

test('split pilot is off by default and accepts only a private HTTPS catalog with designated payer and separate wallet', () => {
  assert.equal(personalSplitConfig({}, 'https://budboost.example'), null);
  assert.throws(() => personalSplitConfig(env, 'http://budboost.example'));
  for (const offers of [
    [{ ...orderOffer, walletId: issuer }], [{ ...orderOffer, customerId: 'unknown' }],
    [orderOffer, { ...orderOffer, id: 'other', learnerId: other }],
  ]) assert.throws(() => personalSplitConfig({ ...env, ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify(offers) }, 'https://budboost.example'));
});

test('Personal split recovery validates sandbox credentials independently of the offer catalog', () => {
  const paused = { ...env, ASAAS_PERSONAL_SPLIT_SANDBOX: '0', ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: '{' };
  assert.equal(personalSplitConfig(paused, 'https://budboost.example'), null);
  assert.deepEqual(personalSplitRecoveryConfig(paused), {
    apiKey: env.ASAAS_SANDBOX_API_KEY, webhookToken: env.ASAAS_SANDBOX_WEBHOOK_TOKEN,
  });
  assert.equal(personalSplitRecoveryConfig({ ...paused, ASAAS_SANDBOX_API_KEY: '$aact_prod_fixture' }), null);
  assert.equal(personalSplitRecoveryConfig({ ...paused, ASAAS_SANDBOX_WEBHOOK_TOKEN: '' }), null);
});

test('checkout is reserved once and uses only the server offer, learner customer and trainer wallet', async t => {
  const f = fixture(t);
  assert.equal((await f.call(other)).status, 404);
  assert.equal((await f.call(trainer, 'POST', '/checkout', { offerId: orderOffer.id })).status, 404);
  assert.equal((await f.call(learner, 'POST', '/checkout', { offerId: orderOffer.id, amountCents: 1 })).status, 400);
  const first = await f.create();
  assert.equal(first.status, 201);
  assert.equal(first.body.orders[0].status, 'ready');
  assert.match(first.body.orders[0].checkoutUrl, /^https:\/\/sandbox\.asaas\.com\//);
  assert.equal(first.body.orders[0].canCancel, true);
  assert.equal(first.body.offers[0].canStartCheckout, false);
  assert.equal((await f.create()).status, 200);
  const requests = f.requests.filter(item => item.pathname === '/checkouts');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, {
    billingTypes: ['CREDIT_CARD'], chargeTypes: ['RECURRENT'], minutesToExpire: 20, externalReference: f.orderId,
    callback: { successUrl: 'https://budboost.example/#/personal-split',
      expiredUrl: 'https://budboost.example/#/personal-split', cancelUrl: 'https://budboost.example/#/personal-split' },
    items: [{ name: orderOffer.label, description: orderOffer.label, quantity: 1, value: 100 }],
    subscription: { cycle: 'MONTHLY', nextDueDate: '2027-01-20' },
    splits: [{ walletId: recipient, percentualValue: 50 }], customer: customerId,
  });
  assert.doesNotMatch(JSON.stringify(first.body), /walletId|cus_fixture|\b50\b/);
});

test('a changed offer cannot resume or alter an existing checkout or its verified split', async t => {
  const f = fixture(t);
  const first = await f.create();
  assert.ok(first.body.orders[0].checkoutUrl);
  for (const terms of [{ amountCents: 20000 }, { customerId: 'cus_other' }, { percentualValue: 75 },
    { walletId: '00000000-0000-4000-8000-000000000005' }]) {
    f.restart([{ ...orderOffer, ...terms }]);
    const { offers, orders } = (await f.call(learner)).body;
    assert.equal(offers[0].canStartCheckout, false);
    assert.equal(orders[0].checkoutUrl, undefined);
    assert.equal(orders[0].canCancel, true);
    assert.equal((await f.create()).status, 409);
  }
  f.pay();
  await f.confirmCheckout();
  const [charge] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(charge.trainerNetCents, 4800);
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts').length, 1);
});

test('the first verified split remains held while older reversal and receipt notices are processed', async t => {
  const f = fixture(t);
  assert.equal((await f.create()).status, 201);
  const payment = f.pay();
  const notice = (event, id, time) => normalizeAsaasWebhook({ event, id, dateCreated: '2027-01-20 ' + time, payment });
  let inbox = f.openInbox();
  inbox.accept(notice('PAYMENT_CHARGEBACK_REQUESTED', 'evt_newer_chargeback', '09:03:00'));
  inbox.accept(notice('PAYMENT_REFUND_IN_PROGRESS', 'evt_older_reversal', '09:01:00'));
  inbox.accept(notice('PAYMENT_RECEIVED', 'evt_older_receipt', '09:02:00'));
  assert.equal(await inbox.run(), 3);
  assert.equal(f.savedOrder().pendingChecks.pay_first.eventId, 'evt_newer_chargeback');
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.restart([]);
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 0);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);
  f.pay('pay_first', { status: 'CHARGEBACK_REQUESTED' });
  f.setTime('2027-01-20T12:00:05Z');
  assert.equal(await inbox.run(), 1);
  const [charge] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(charge.status, 'CHARGEBACK_REQUESTED');
  assert.equal(charge.trainerNetCents, null);
});

test('only a verified first payment and matching recurring template are reconciled, with scoped statement and no duplicate', async t => {
  const f = fixture(t);
  await f.create();
  f.pay('pay_first', { customer: 'cus_wrong' });
  await f.confirmCheckout();
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries.length, 0);
  const payment = f.pay();
  f.setCustomer('cus_wrong');
  await f.confirmCheckout();
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries.length, 0);
  f.setCustomer(customerId);
  await f.confirmCheckout();
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
  assert.equal((await f.call(learner, 'GET', '/statement')).status, 404);
  const readBefore = f.requests.length;
  await f.send('PAYMENT_RECEIVED', { payment }, '2027-01-20 09:10:00', 'evt_duplicate');
  await f.send('PAYMENT_RECEIVED', { payment }, '2027-01-20 09:10:00', 'evt_duplicate');
  assert.equal(f.requests.length, readBefore + 1);
  const statement = await f.call(trainer, 'GET', '/statement');
  assert.equal(statement.body.entries.length, 1);
  const [row] = statement.body.entries;
  assert.deepEqual([row.grossCents, row.feesCents, row.trainerNetCents, row.issuerNetCents], [10000, 400, 4800, 4800]);
  assert.equal(row.learnerName, 'Aluna de teste');
  assert.doesNotMatch(JSON.stringify(statement.body), /wallet|cus_fixture|sub_fixture/);
});

test('resolves the paid checkout using the original terms when payment summaries or details contain contradictions', async t => {
  const f = fixture(t);
  assert.equal((await f.create()).status, 201);
  const payment = f.pay();
  const wrongReference = f.pay('pay_wrong_reference', { checkoutSession: checkoutId, externalReference: 'other_order' });
  const wrongMethod = f.pay('pay_wrong_method', { checkoutSession: checkoutId, billingType: 'BOLETO' });
  const wrongAmount = f.pay('pay_wrong_amount', { checkoutSession: checkoutId, value: 120 });
  const staleAmount = f.pay('pay_stale_amount', { checkoutSession: checkoutId, value: 140 });
  const wrongCustomer = f.pay('pay_wrong_customer', { checkoutSession: checkoutId, customer: 'cus_other' });
  f.setPaymentSummaries([wrongReference, wrongMethod, wrongAmount, { ...staleAmount, value: 100 }, wrongCustomer, payment]);

  assert.equal(await f.confirmCheckout(), true);
  assert.equal(f.savedOrder().initialPaymentId, payment.id);
  assert.equal(f.savedOrder().subscriptionId, subscriptionId);
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
  const details = f.requests.filter(({ pathname }) => pathname.startsWith('/payments/pay_')).map(({ pathname }) => pathname);
  assert.deepEqual(details, ['/payments/pay_wrong_reference', '/payments/pay_wrong_method', '/payments/pay_wrong_amount',
    '/payments/pay_stale_amount', '/payments/pay_wrong_customer', '/payments/pay_first']);
  const { body } = await f.call(trainer, 'GET', '/statement');
  assert.deepEqual(body.entries.map(row => [row.orderId, row.paymentId, row.trainerNetCents]), [[f.orderId, payment.id, 4800]]);
  assert.equal((await f.call(other, 'GET', '/statement')).status, 404);
});

test('an early receipt cannot bind a charge with contradictory or incomplete canonical terms', async t => {
  const f = fixture(t);
  await f.create();
  for (const [id, terms] of [
    ['pay_early_wrong_method', { billingType: 'PIX' }],
    ['pay_early_wrong_amount', { value: 120 }],
    ['pay_early_installment', { installment: 'ins_other' }],
  ]) {
    const payment = f.pay(id, { checkoutSession: checkoutId, ...terms });
    assert.equal(await f.send('PAYMENT_RECEIVED', { payment: { ...payment, value: 100, billingType: 'CREDIT_CARD', installment: null } }), true);
    assert.equal(f.savedOrder().initialPaymentId, undefined);
    assert.equal(f.savedOrder().subscriptionId, undefined);
  }
  const checking = f.pay('pay_early_incomplete', { checkoutSession: checkoutId, value: null, billingType: null, customer: null });
  const receipt = () => f.send('PAYMENT_RECEIVED', { payment: checking }, '2027-01-20 09:05:00', 'evt_early_incomplete');
  await assert.rejects(receipt(), /verification pending/);
  assert.equal(f.savedOrder().initialPaymentId, undefined);
  assert.equal(f.savedOrder().subscriptionId, undefined);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.pay(checking.id, { checkoutSession: 'checkout_other' });
  const paid = f.pay();
  f.setCustomer(null);
  await assert.rejects(f.send('PAYMENT_RECEIVED', { payment: paid }), /verification pending/);
  assert.equal(f.savedOrder().initialPaymentId, undefined);
  f.setCustomer(customerId);
  assert.equal(await f.confirmCheckout(), true);
  assert.equal(f.savedOrder().initialPaymentId, paid.id);
  assert.equal(f.savedOrder().subscriptionId, subscriptionId);
  assert.equal(await receipt(), true);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries.map(row => [row.paymentId, row.trainerNetCents]), [[paid.id, 4800]]);
});

test('a receipt before checkout confirmation cannot bind one of two compatible payments', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  const otherPayment = f.pay('pay_other_eligible', { checkoutSession: checkoutId, dueDate: '2027-02-20' });
  f.setPaymentSummaries([paid, { ...otherPayment, value: 120 }]);
  const receipt = normalizeAsaasWebhook({ id: 'evt_receipt_before_checkout', event: 'PAYMENT_RECEIVED',
    payment: paid, dateCreated: '2027-01-20 09:05:00' });

  let inbox = f.openInbox();
  assert.equal(inbox.accept(receipt), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().review, true);
  assert.equal(f.savedOrder().initialPaymentId, undefined);
  assert.equal(f.savedOrder().subscriptionId, undefined);
  assert.equal(await f.confirmCheckout(), true);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.pay(otherPayment.id, { checkoutSession: checkoutId, customer: 'cus_other' });
  f.restart([]);
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(receipt), false);
  assert.equal(f.savedOrder().review, undefined);
  assert.equal(f.savedOrder().initialPaymentId, paid.id);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries.map(row => [row.paymentId, row.trainerNetCents]), [[paid.id, 4800]]);
});

test('a receipt can recover before it appears in the checkout listing, but waits while the listing is unavailable', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  const receipt = () => f.send('PAYMENT_RECEIVED', { payment: paid }, '2027-01-20 09:05:00', 'evt_receipt_list_lag');
  f.failListing(true);
  await assert.rejects(receipt());
  assert.equal(f.savedOrder().initialPaymentId, undefined);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.failListing(false);
  f.setPaymentSummaries([]);
  f.restart([]);
  assert.equal(await receipt(), true);
  assert.equal(f.savedOrder().initialPaymentId, paid.id);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries.map(row => [row.paymentId, row.trainerNetCents]), [[paid.id, 4800]]);
});

test('keeps the same notice retryable when another candidate has incomplete canonical terms', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  // Even when the listing already has full terms, the detail can still be incomplete.
  const partial = f.pay('pay_partial_candidate', { checkoutSession: checkoutId, subscription: null, value: null });
  f.setPaymentSummaries([paid, { ...partial, subscription: subscriptionId, value: 100 }]);
  const notice = paidCheckoutNotice(f, 'evt_partial_candidate');
  let inbox = f.openInbox();
  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().checkoutPaymentCheck.eventId, notice.id);
  assert.equal(f.savedOrder().subscriptionId, undefined);
  assert.equal((await f.call(learner)).body.orders[0].status, 'review');
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);
  await assert.rejects(f.send('PAYMENT_RECEIVED', { payment: paid }), /verification pending/);

  f.setSubscriptionReference(null);
  f.pay(partial.id, { checkoutSession: null, externalReference: null });
  f.restart([]);
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().checkoutPaymentCheck.eventId, notice.id);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.pay(partial.id, { checkoutSession: checkoutId, customer: 'cus_other' });
  f.setTime('2027-01-20T12:00:15Z');
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(notice), false);
  assert.equal(f.savedOrder().checkoutPaymentCheck, undefined);
  assert.equal(f.savedOrder().initialPaymentId, paid.id);
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries.map(row => row.paymentId), [paid.id]);
});

test('requires an unambiguous charge to recover a completed legacy checkout review without replaying its notice', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  const otherPayment = f.pay('pay_another_eligible', { checkoutSession: checkoutId, dueDate: '2027-02-20' });
  const notice = paidCheckoutNotice(f, 'evt_checkout_legacy_review');
  let inbox = f.openInbox();
  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  // Older releases stored this review status and acknowledged the notice without a charge binding.
  assert.equal(f.savedOrder().checkoutPaid, true);
  assert.equal(f.savedOrder().review, true);
  assert.equal(f.savedOrder().checkoutPaymentCheck, undefined);
  assert.equal(f.savedOrder().subscriptionId, undefined);
  assert.equal(f.savedOrder().initialPaymentId, undefined);

  f.restart([]);
  await f.retryPaymentChecks();
  assert.equal((await f.call(learner)).body.orders[0].status, 'review');
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);
  await assert.rejects(f.send('PAYMENT_RECEIVED', { payment: otherPayment }), /verification pending/);

  f.pay(otherPayment.id, { checkoutSession: 'checkout_other' });
  f.restart([]);
  f.setTime('2027-01-20T12:05:00Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 0);
  assert.equal(inbox.accept(notice), false);
  await f.retryPaymentChecks();
  assert.equal(f.savedOrder().initialPaymentId, paid.id);
  assert.equal(f.savedOrder().review, undefined);
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries.map(row => [row.paymentId, row.trainerNetCents]), [[paid.id, 4800]]);
  const requests = f.requests.length;
  await f.retryPaymentChecks();
  assert.equal(f.requests.length, requests);
  assert.equal(f.requests.filter(({ method, pathname }) => method === 'POST' && pathname === '/checkouts').length, 1);
});

test('an incomplete first settlement retries only when the provider confirms the order identity and terms', async t => {
  const f = fixture(t);
  await f.create();
  const payment = f.pay();
  const notify = () => f.send('PAYMENT_SPLIT_DONE', { payment }, '2027-01-20 09:10:00', 'evt_waiting_link', { splitId });
  for (const mismatch of [{ customer: 'cus_wrong' }, { value: 101 }, { checkoutSession: 'checkout_wrong' },
    { externalReference: 'personal_split_other' }]) {
    f.pay(payment.id, { subscription: null, checkoutSession: null, ...mismatch });
    assert.equal(await notify(), true);
    assert.equal(f.savedOrder().subscriptionId, undefined);
  }
  f.pay(payment.id, { subscription: null });
  await assert.rejects(notify, /verification pending/);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);
  f.pay();
  assert.equal(await notify(), true);
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries.length, 1);
});

test('recovers a created checkout after the response is lost and confirms a previously bound pending payment', async t => {
  const f = fixture(t);
  f.setCheckoutWait(async () => { throw Error('simulated lost response'); });
  assert.equal((await f.create()).status, 503);
  await f.send('CHECKOUT_CREATED', { checkout: {
    id: checkoutId, externalReference: f.orderId, status: 'ACTIVE', chargeTypes: ['RECURRENT'],
  } });
  assert.equal((await f.create()).body.orders[0].status, 'ready');
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts').length, 1);
  const pending = f.pay('pay_first', { status: 'PENDING', split: [] });
  await f.send('PAYMENT_CREATED', { payment: pending });
  assert.equal((await f.call(learner)).body.orders[0].status, 'pending');
  f.pay();
  await f.confirmCheckout();
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries.length, 1);
});

test('renewals, overdue notices, settlement, late estorno and retry reconcile a single entry per provider charge', async t => {
  const f = fixture(t);
  await f.create();
  const first = f.pay();
  await f.confirmCheckout();
  f.setTime('2027-02-20T12:00:00Z');
  const overdue = f.pay('pay_february', { dueDate: '2027-02-20', status: 'OVERDUE',
    split: [{ ...first.split[0], status: 'PENDING', totalValue: null }] });
  await f.send('PAYMENT_OVERDUE', { payment: overdue }, '2027-02-20 09:00:00');
  assert.equal((await f.call(learner)).body.orders[0].status, 'overdue');
  const renewed = f.pay('pay_february', { dueDate: '2027-02-20' });
  await f.send('PAYMENT_SPLIT_DONE', { payment: renewed }, '2027-02-20 09:05:00', 'evt_feb_split', { splitId });
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');

  const refunded = { ...renewed, status: 'REFUNDED', split: [{ ...renewed.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] };
  const notifyRefund = () => f.send('PAYMENT_REFUNDED', { payment: refunded }, '2027-02-21 09:00:00', 'evt_refund');
  await assert.rejects(notifyRefund, /verification pending/);
  let [pending] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(pending.trainerNetCents, null);
  assert.ok(pending.issues.includes('verification-pending'));
  f.pay('pay_february', refunded);
  await notifyRefund();
  await f.send('PAYMENT_RECEIVED', { payment: renewed }, '2027-02-20 09:07:00');
  const entries = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(entries.length, 2);
  const [feb, jan] = entries;
  assert.deepEqual([feb.status, feb.trainerNetCents, feb.issuerNetCents, feb.customerRefundedCents], ['REFUNDED', 0, -400, 10000]);
  assert.equal(jan.trainerNetCents, 4800);
  assert.equal((await f.call(learner)).body.orders[0].status, 'suspended');
});

test('a charge-level split expiry waits for the terminal state of its own renewal after restart', async t => {
  for (const status of ['CANCELLED', 'DONE']) await t.test(status, async t => {
    const f = fixture(t);
    f.restart([{ ...orderOffer, percentualValue: undefined, fixedCents: 9500 }]);
    f.setTemplate([{ walletId: recipient, fixedValue: 95 }]);
    assert.equal((await f.create()).status, 201);
    const rule = { walletId: recipient, fixedValue: 95 };
    f.pay('pay_first', { split: [{ ...rule, id: splitId, status: 'DONE', totalValue: 95 }] });
    await f.confirmCheckout();

    const renewal = 'pay_february';
    const renewalSplitId = '00000000-0000-4000-8000-000000000004';
    const blockedSplit = { ...rule, id: renewalSplitId, status: 'BLOCKED_BY_VALUE_DIVERGENCE' };
    const blocked = f.pay(renewal, { dueDate: '2027-02-20', netValue: 90, split: [blockedSplit] });
    f.setTime('2027-02-24T12:00:00Z');
    const block = { id: 'evt_renewal_split_block', event: 'PAYMENT_SPLIT_DIVERGENCE_BLOCK', dateCreated: '2027-02-20 09:00:00', payment: blocked };
    assert.equal((await f.postNotice(block)).status, 200);
    assert.equal(await f.openInbox().run(), 1);
    const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
    const [previousRenewal, previousFirst] = await statement();
    assert.equal(previousFirst.trainerNetCents, 9500);
    assert.equal(previousRenewal.splitStatus, 'BLOCKED_BY_VALUE_DIVERGENCE');
    assert.equal(previousRenewal.trainerNetCents, null);

    const terminalSplit = { ...blockedSplit, status, ...(status === 'DONE' ? { totalValue: 95 } : {}) };
    const terminal = { ...blocked, netValue: status === 'DONE' ? 97 : 90, split: [terminalSplit] };
    const finished = { id: 'evt_renewal_split_finished', event: 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
      dateCreated: '2027-02-24 09:00:00', payment: { ...blocked, split: [{ ...blockedSplit, status: 'CANCELLED' }] },
      additionalInfo: { splitId: renewalSplitId } };
    const unrelated = { ...finished, id: 'evt_unrelated_split_finished', additionalInfo: { splitId } };
    assert.equal((await f.postNotice(unrelated)).status, 200);
    assert.equal(await f.openInbox().run(), 1);
    assert.deepEqual(await statement(), [previousRenewal, previousFirst]);
    assert.equal((await f.postNotice(finished)).status, 200);
    assert.equal(await f.openInbox().run(), 1);
    assert.deepEqual(await statement(), [previousRenewal, previousFirst]);

    f.restart([]);
    f.setTime('2027-02-24T12:00:05Z');
    const divergentSplit = status === 'CANCELLED' ? { ...terminalSplit, id: splitId } : { ...terminalSplit, walletId: issuer };
    f.pay(renewal, { ...terminal, split: [divergentSplit] });
    assert.equal(await f.openInbox().run(), 1);
    assert.deepEqual(await statement(), [previousRenewal, previousFirst]);

    f.setTime('2027-02-24T12:00:15Z');
    f.pay(renewal, terminal);
    assert.equal(await f.openInbox().run(), 1);
    const completed = await statement();
    assert.deepEqual(completed[1], previousFirst);
    assert.deepEqual([completed[0].paymentId, completed[0].splitStatus, completed[0].trainerNetCents],
      [renewal, status, status === 'DONE' ? 9500 : null]);

    assert.equal((await f.postNotice(finished)).status, 200);
    assert.equal(await f.openInbox().run(), 0);
    f.pay(renewal, blocked);
    const delayed = { ...finished, id: 'evt_renewal_split_finished_delayed', dateCreated: '2027-02-23 09:00:00' };
    assert.equal((await f.postNotice(delayed)).status, 200);
    assert.equal(await f.openInbox().run(), 1);
    assert.deepEqual(await statement(), completed);
    assert.equal(f.requests.some(item => item.method === 'DELETE'), false);
  });
});

test('a charge-level split expiry cannot clear a full refund awaiting confirmation', async t => {
  const f = fixture(t);
  f.restart([{ ...orderOffer, percentualValue: undefined, fixedCents: 9500 }]);
  f.setTemplate([{ walletId: recipient, fixedValue: 95 }]);
  await f.create();
  const split = { id: splitId, walletId: recipient, fixedValue: 95, status: 'BLOCKED_BY_VALUE_DIVERGENCE' };
  const paymentId = 'pay_first';
  const blocked = f.pay(paymentId, { netValue: 90, split: [split] });
  await f.confirmCheckout();
  const cancelled = { ...blocked, split: [{ ...split, status: 'CANCELLED' }] };
  const refunded = { ...cancelled, status: 'REFUNDED', refunds: [{ status: 'DONE', value: 100, refundedSplits: [] }] };
  const refund = { id: 'evt_refund_during_split_divergence', event: 'PAYMENT_REFUNDED',
    dateCreated: '2027-01-20 11:00:00', payment: refunded };
  assert.equal((await f.postNotice(refund)).status, 200);
  assert.equal(await f.openInbox().run(), 1);
  const hold = f.savedOrder().pendingChecks?.[paymentId];
  assert.deepEqual(hold?.finalRefund, { full: true });

  const finished = { id: 'evt_split_expired_during_refund', event: 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
    dateCreated: '2027-01-20 11:01:00', payment: cancelled };
  f.pay(paymentId, cancelled);
  assert.equal((await f.postNotice(finished)).status, 200);
  assert.equal(await f.openInbox().run(), 1);
  assert.deepEqual(f.savedOrder().pendingChecks?.[paymentId], hold);
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  assert.ok((await statement()).issues.includes('verification-pending'));

  f.restart([]);
  f.pay(paymentId, refunded);
  f.setTime('2027-01-20T12:00:05Z');
  assert.equal(await f.openInbox().run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.[paymentId], undefined);
  const completed = await statement();
  assert.deepEqual([completed.status, completed.splitStatus, completed.customerRefundedCents], ['REFUNDED', 'CANCELLED', 10000]);
});

test('a split expiry can resume its own legacy verification hold on an already settled split', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const partial = f.pay(paid.id, { ...paid, status: 'PARTIALLY_REFUNDED',
    refunds: [{ status: 'DONE', value: 20, refundedSplits: [] }] });
  await f.send('PAYMENT_PARTIALLY_REFUNDED', { payment: partial }, '2027-01-20 11:00:00');
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const original = await statement();
  assert.deepEqual([original.splitStatus, original.customerRefundedCents, original.trainerNetCents], ['DONE', 2000, 4800]);

  const finished = { id: 'evt_legacy_split_expiry', event: 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
    dateCreated: '2027-01-20 11:01:00', payment: paid, additionalInfo: { splitId } };
  f.seedLegacyPaymentCheck(finished, normalizeAsaasWebhook(finished).at);
  f.restart([]);
  assert.equal((await f.postNotice(finished)).status, 200);
  f.pay(paid.id, paid);
  assert.equal(await f.openInbox().run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.[paid.id]?.eventId, finished.id);
  assert.ok((await statement()).issues.includes('verification-pending'));

  f.setTime('2027-01-20T12:00:05Z');
  f.pay(paid.id, { ...partial, split: [{ ...paid.split[0], status: 'CANCELLED' }] });
  assert.equal(await f.openInbox().run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.[paid.id]?.eventId, finished.id);
  assert.equal((await statement()).splitStatus, 'DONE');

  f.setTime('2027-01-20T12:00:15Z');
  f.pay(paid.id, partial);
  assert.equal(await f.openInbox().run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.[paid.id], undefined);
  assert.deepEqual(await statement(), original);
});

test('cancellation is private, retryable across provider failure and independent of a revoked link', async t => {
  const f = fixture(t);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  f.revokeLink();
  const body = { orderId: f.orderId };
  assert.equal((await f.call(trainer, 'POST', '/cancel', body)).status, 404);
  f.failCancel(true);
  assert.equal((await f.call(learner, 'POST', '/cancel', body)).status, 503);
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelling');
  f.failCancel(false);
  assert.equal((await f.call(learner, 'POST', '/cancel', body)).body.orders[0].status, 'cancelled');
  assert.equal((await f.call(learner, 'POST', '/cancel', body)).body.orders[0].status, 'cancelled');
  assert.equal(f.requests.filter(item => item.method === 'DELETE').length, 2);
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries[0].trainerNetCents, 4800);
});

test('an inconclusive checkout cancellation stays retryable across restart and ignores the old sent flag', async t => {
  const f = fixture(t);
  await f.create();
  const cancel = () => f.call(learner, 'POST', '/cancel', { orderId: f.orderId });
  f.setCheckoutCancel(() => Response.json({ id: checkoutId, status: 'ACTIVE' }));
  assert.equal((await cancel()).status, 503);
  f.seedLegacyCancellation();
  for (const result of [null, { status: 'CANCELED' }, { id: 'unrelated_checkout', status: 'CANCELED' },
    { id: checkoutId, status: 'CANCELED', externalReference: 'unrelated_order' }]) {
    f.setCheckoutCancel(() => result ? Response.json(result) : new Response(null, { status: 404 }));
    assert.equal((await cancel()).status, 503);
    const [order] = (await f.call(learner)).body.orders;
    assert.equal(order.status, 'cancelling');
    assert.equal(order.canCancel, true);
    assert.equal(order.checkoutUrl, undefined);
  }
  f.setCheckoutCancel(() => Response.json({ id: checkoutId, status: 'CANCELED', externalReference: f.orderId }));
  assert.equal((await cancel()).body.orders[0].status, 'cancelled');
  assert.equal((await cancel()).body.orders[0].status, 'cancelled');
  assert.equal(f.savedOrder().checkoutCancelSent, undefined);
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts/' + checkoutId + '/cancel').length, 6);
});

test('a confirmed cancellation webhook stops retries after a checkout cancellation returned an empty body', async t => {
  const f = fixture(t);
  await f.create();
  f.setCheckoutCancel(() => new Response(null, { status: 200 }));
  const cancel = () => f.call(learner, 'POST', '/cancel', { orderId: f.orderId });
  assert.equal((await cancel()).status, 503);
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelling');
  await f.send('CHECKOUT_CANCELED', { checkout: { id: checkoutId, externalReference: f.orderId,
    status: 'CANCELED', chargeTypes: ['RECURRENT'] } });
  assert.equal((await cancel()).body.orders[0].status, 'cancelled');
  f.restart();
  assert.equal((await cancel()).body.orders[0].status, 'cancelled');
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts/' + checkoutId + '/cancel').length, 1);
});

test('unverified checkout responses do not cause an unbounded retry burst', async t => {
  const f = fixture(t);
  await f.create();
  const cancel = () => f.call(learner, 'POST', '/cancel', { orderId: f.orderId });
  const attempts = () => f.requests.filter(item => item.pathname === '/checkouts/' + checkoutId + '/cancel').length;
  f.setCheckoutCancel(() => Response.json({ id: checkoutId, status: 'ACTIVE' }));
  for (let i = 0; i < 10; i++) assert.equal((await cancel()).status, 503);
  assert.equal(attempts(), 8);
  assert.equal(f.savedOrder().cancelRequested, true);
  f.setTime('2027-01-20T12:06:00Z');
  f.setCheckoutCancel(() => Response.json({ id: checkoutId, status: 'EXPIRED' }));
  assert.equal((await cancel()).body.orders[0].status, 'expired');
  assert.equal(attempts(), 9);
});

test('a verified expiry closes an unresolved checkout and a later paid event still reconciles the charge', async t => {
  const f = fixture(t);
  await f.create();
  f.setCheckoutCancel(() => new Response(null, { status: 503 }));
  assert.equal((await f.call(learner, 'POST', '/cancel', { orderId: f.orderId })).status, 503);
  const checkout = { id: checkoutId, externalReference: f.orderId, chargeTypes: ['RECURRENT'] };
  await f.send('CHECKOUT_EXPIRED', { checkout: { ...checkout, status: 'ACTIVE' } });
  await f.send('CHECKOUT_EXPIRED', { checkout: { ...checkout, externalReference: 'unrelated_order', status: 'EXPIRED' } });
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelling');
  await f.send('CHECKOUT_EXPIRED', { checkout: { ...checkout, status: 'EXPIRED' } });
  await f.send('CHECKOUT_CANCELED', { checkout: { ...checkout, status: 'CANCELED' } });
  const expired = (await f.call(learner)).body;
  assert.equal(expired.orders[0].status, 'expired');
  assert.equal(expired.orders[0].canCancel, false);
  assert.equal(expired.offers[0].canStartCheckout, true);
  assert.equal(f.savedOrder().cancelRequested, false);

  f.pay();
  await f.confirmCheckout();
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
  assert.equal(f.requests.filter(item => item.method === 'DELETE').length, 1);
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries[0].trainerNetCents, 4800);
});

test('a PAID cancellation result preserves the request until a witnessed payment links the renewal', async t => {
  const f = fixture(t);
  await f.create();
  f.setCheckoutCancel(() => Response.json({ id: checkoutId, status: 'PAID' }));
  const cancel = () => f.call(learner, 'POST', '/cancel', { orderId: f.orderId });
  assert.equal((await cancel()).body.orders[0].status, 'cancelling');
  f.restart();
  await f.send('CHECKOUT_CANCELED', { checkout: { id: checkoutId, status: 'CANCELED', chargeTypes: ['RECURRENT'] } });
  assert.equal((await cancel()).body.orders[0].status, 'cancelling');
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts/' + checkoutId + '/cancel').length, 1);
  assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, []);

  f.pay();
  await f.confirmCheckout();
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries[0].trainerNetCents, 4800);
});

test('a cancellation already in flight stops the subscription bound concurrently by verified payment', async t => {
  const f = fixture(t);
  await f.create();
  const cancellationWaiting = Promise.withResolvers();
  const providerResponse = Promise.withResolvers();
  f.setCheckoutCancel(() => {
    cancellationWaiting.resolve();
    return providerResponse.promise;
  });
  const cancel = () => f.call(learner, 'POST', '/cancel', { orderId: f.orderId });
  const first = cancel();
  await cancellationWaiting.promise;
  const duplicate = cancel();
  f.pay();
  const paid = f.confirmCheckout();
  try {
    for (let attempt = 0; attempt < 50 && !f.savedOrder().subscriptionId; attempt++) await delay(10);
    assert.equal(f.savedOrder().subscriptionId, subscriptionId);
  } finally {
    providerResponse.resolve(new Response(null, { status: 503 }));
  }
  const [cancelled, replay, reconciled] = await Promise.all([first, duplicate, paid]);
  assert.equal(cancelled.body.orders[0].status, 'cancelled');
  assert.equal(replay.body.orders[0].status, 'cancelled');
  assert.equal(reconciled, true);
  assert.equal(f.requests.filter(item => item.pathname === '/checkouts/' + checkoutId + '/cancel').length, 1);
  assert.equal(f.requests.filter(item => item.method === 'DELETE' && item.pathname === '/subscriptions/' + subscriptionId).length, 1);
  const [entry] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(entry.trainerNetCents, 4800);
});

for (const confirmation of ['absent', 'deleted']) {
  test(`a deletion notice is retried until the same subscription is verified ${confirmation}`, async t => {
    const f = fixture(t);
    await f.create();
    f.pay();
    await f.confirmCheckout();
    const before = (await f.call(trainer, 'GET', '/statement')).body.entries;
    const sendDeleted = () => f.send('SUBSCRIPTION_DELETED', { subscription: {
      id: subscriptionId, externalReference: f.orderId, deleted: true,
    } }, '2027-01-20 09:15:00', 'evt_subscription_deleted_once');
    const lookups = () => f.requests.filter(item => item.method === 'GET' && item.pathname === '/subscriptions/' + subscriptionId).length;
    assert.equal(lookups(), 1);
    await assert.rejects(sendDeleted, /verification pending/);
    assert.equal((await f.call(learner)).body.orders[0].status, 'active');
    assert.equal(lookups(), 2);

    f.restart();
    if (confirmation === 'absent') f.setSubscriptionStatus(null);
    else f.setSubscriptionDeleted();
    assert.equal(await sendDeleted(), true);
    assert.equal(await sendDeleted(), true);
    assert.equal(lookups(), 3);
    assert.equal(f.savedOrder().subscriptionId, subscriptionId);
    assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
    assert.deepEqual((await f.call(trainer, 'GET', '/statement')).body.entries, before);
    assert.equal(f.requests.filter(item => item.method === 'DELETE').length, 0);
  });
}

test('a stale receipt does not clear a verified refund hold, and a verified newer denial restores it', async t => {
  const f = fixture(t);
  await f.create();
  const received = f.pay();
  await f.confirmCheckout();
  const refundInProgress = f.pay('pay_first', { status: 'REFUND_IN_PROGRESS',
    refunds: [{ status: 'PENDING', value: 100, refundedSplits: [{ id: splitId, value: 48, done: false }] }] });
  await f.send('PAYMENT_REFUND_IN_PROGRESS', { payment: refundInProgress }, '2027-01-20 10:00:00');
  assert.equal((await f.call(learner)).body.orders[0].status, 'suspended');
  const lookup = f.pay('pay_first', received);
  await f.send('PAYMENT_RECEIVED', { payment: lookup }, '2027-01-20 09:30:00');
  assert.equal((await f.call(learner)).body.orders[0].status, 'suspended');
  await f.send('PAYMENT_REFUND_DENIED', { payment: lookup }, '2027-01-20 11:00:00');
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');
});

test('a later chargeback receipt waits for the bound charge and restores the same trainer entry after restart', async t => {
  const f = fixture(t);
  assert.equal((await f.create()).status, 201);
  const paid = f.pay();
  await f.confirmCheckout();
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
  const [original] = await statement();
  assert.equal(original.trainerNetCents, 4800);
  const held = f.pay('pay_first', { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL' });
  const notice = (id, event, time, payment = paid) => normalizeAsaasWebhook({ id, event, payment,
    dateCreated: '2027-01-20 ' + time });
  const hold = notice('evt_a4_hold', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL', '10:00:00', held);
  let inbox = f.openInbox();
  inbox.accept(hold);
  assert.equal(await inbox.run(), 1);
  const [suspended] = await statement();
  assert.equal(suspended.status, 'AWAITING_CHARGEBACK_REVERSAL');
  assert.equal(suspended.trainerNetCents, null);

  f.pay('pay_first', paid);
  for (const other of [
    notice('evt_a4_old_receipt', 'PAYMENT_RECEIVED', '09:59:00'),
    notice('evt_a4_other_checkout', 'PAYMENT_RECEIVED', '10:01:00', { ...paid, checkoutSession: 'other_checkout' }),
    notice('evt_a4_invalid_subscription', 'PAYMENT_RECEIVED', '10:02:00', { ...paid, subscription: 42 }),
  ]) inbox.accept(other);
  assert.equal(await inbox.run(), 3);
  assert.deepEqual(await statement(), [suspended]);
  assert.equal(f.savedOrder().observedAt.pay_first, hold.at);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);

  f.pay('pay_first', held);
  const restored = notice('evt_a4_restored', 'PAYMENT_RECEIVED', '11:00:00');
  inbox.accept(restored);
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks.pay_first.eventId, restored.id);
  assert.equal(f.savedOrder().observedAt.pay_first, hold.at);
  assert.deepEqual(await statement(), [{ ...suspended, issues: ['verification-pending'] }]);

  f.pay('pay_first', { ...paid, status: 'CONFIRMED' });
  f.restart([]);
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks.pay_first.eventId, restored.id);
  assert.deepEqual(await statement(), [{ ...suspended, issues: ['verification-pending'] }]);

  f.pay('pay_first', paid);
  f.setTime('2027-01-20T12:00:15Z');
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(restored), false);
  assert.equal(f.savedOrder().observedAt.pay_first, restored.at);
  assert.equal(f.savedOrder().pendingChecks.pay_first, undefined);
  assert.deepEqual(await statement(), [original]);
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');

  const refunded = f.pay('pay_first', { ...paid, status: 'REFUNDED', split: [{ ...paid.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] });
  inbox.accept(notice('evt_a4_final_refund', 'PAYMENT_REFUNDED', '11:15:00', refunded));
  assert.equal(await inbox.run(), 1);
  const [settled] = await statement();
  assert.deepEqual([settled.status, settled.trainerNetCents], ['REFUNDED', 0]);
  assert.equal(inbox.accept(restored), false);
  assert.deepEqual(await statement(), [settled]);
  assert.equal(f.requests.filter(({ method, pathname }) => method === 'POST' && pathname === '/checkouts').length, 1);
});

test('a chargeback receipt with a stale lookup withholds the last paid entry even before the adverse notice', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const readEntry = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const original = await readEntry();
  f.pay('pay_first', { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL' });
  const received = () => f.send('PAYMENT_CONFIRMED', { payment: paid }, '2027-01-20 10:00:00', 'evt_a4_receipt_first');
  await assert.rejects(received(), /verification pending/);
  assert.deepEqual(await readEntry(), { ...original, trainerNetCents: null, issuerNetCents: null, issues: ['verification-pending'] });
  f.pay('pay_first', paid);
  f.restart([]);
  await received();
  assert.deepEqual(await readEntry(), original);
});

test('a final split refund keeps the balance withheld through lookup failure, restart and later receipts', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const row = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  assert.equal((await row()).trainerNetCents, 4800);
  const refunded = { ...paid, status: 'REFUNDED', split: [{ ...paid.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] };
  const refundNotice = () => f.send('PAYMENT_REFUNDED', { payment: refunded }, '2027-01-20 11:05:00', 'evt_final');

  f.failLookup(true);
  await assert.rejects(refundNotice, /verification pending/);
  assert.equal((await row()).trainerNetCents, null);
  f.restart();
  f.failLookup(false);
  f.pay('pay_first', { ...paid, status: 'REFUND_IN_PROGRESS', refunds: [{ value: 100, status: 'PENDING' }] });
  await assert.rejects(refundNotice, /verification pending/);

  f.pay('pay_first', paid);
  await f.send('PAYMENT_RECEIVED', { payment: paid }, '2027-01-20 11:06:00', 'evt_lagging_receipt');
  assert.equal((await row()).trainerNetCents, null);
  assert.ok((await row()).issues.includes('verification-pending'));

  f.pay('pay_first', refunded);
  await refundNotice();
  await refundNotice();
  f.restart();
  const saved = await row();
  assert.deepEqual([saved.status, saved.trainerNetCents, saved.customerRefundedCents, saved.issues], ['REFUNDED', 0, 10000, []]);
  await f.send('PAYMENT_PARTIALLY_REFUNDED', { payment: paid }, '2027-01-20 11:04:00', 'evt_partial_delayed');
  assert.deepEqual(await row(), saved);
});

test('a final split refund waits when a known charge lookup omits the customer or subscription', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const row = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const original = await row();
  assert.equal(original.trainerNetCents, 4800);
  const refunded = { ...paid, status: 'REFUNDED', split: [{ ...paid.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] };
  const notice = (id, payment = refunded, time = '11:05:00') => normalizeAsaasWebhook({ id, event: 'PAYMENT_REFUNDED', payment,
    dateCreated: `2027-01-20 ${time}` });
  let inbox = f.openInbox();

  f.pay('pay_first', { ...refunded, customer: 'other_customer', subscription: undefined });
  inbox.accept(notice('evt_conflicting_split_link'));
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(await row(), original);

  f.pay('pay_first', { ...refunded, value: 110, subscription: undefined });
  inbox.accept(notice('evt_conflicting_split_amount'));
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(await row(), original);

  f.pay('pay_first', { ...refunded, customer: undefined, subscription: undefined });
  const refund = notice('evt_incomplete_split_link');
  inbox.accept(notice('evt_conflicting_split_notice', { ...refunded, subscription: 'sub_elsewhere' }));
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(await row(), original);
  inbox.accept(refund);
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(f.savedOrder().pendingChecks?.pay_first?.finalRefund, { full: true });
  assert.equal((await row()).trainerNetCents, null);

  f.restart([]);
  inbox = f.openInbox();
  f.pay('pay_first', { ...refunded, customer: undefined });
  f.setTime('2027-01-20T12:00:05Z');
  assert.equal(await inbox.run(), 1);
  assert.equal((await row()).trainerNetCents, null);

  f.pay('pay_first', refunded);
  f.setTime('2027-01-20T12:00:15Z');
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(refund), false);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);
  const settled = await row();
  assert.deepEqual([settled.status, settled.trainerNetCents, settled.customerRefundedCents], ['REFUNDED', 0, 10000]);

  f.pay('pay_first', { ...refunded, customer: undefined, subscription: undefined });
  inbox.accept(notice('evt_older_split_refund', refunded, '11:04:00'));
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);
  assert.deepEqual(await row(), settled);
});

test('a renewal receipt waits for the customer of the bound subscription to appear in the lookup', async t => {
  const f = fixture(t);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
  const [original] = await statement();

  f.setTime('2027-02-20T12:00:00Z');
  const renewal = f.pay('pay_next', { dueDate: '2027-02-20', split: [{
    id: 'split_next', walletId: recipient, percentualValue: 50, totalValue: 48, status: 'DONE',
  }] });
  const receipt = normalizeAsaasWebhook({ id: 'evt_a4_incomplete_renewal', event: 'PAYMENT_RECEIVED',
    payment: renewal, dateCreated: '2027-02-20 11:00:00' });
  f.pay('pay_next', { ...renewal, customer: undefined });
  let inbox = f.openInbox();
  inbox.accept(normalizeAsaasWebhook({ id: 'evt_a4_conflicting_renewal', event: 'PAYMENT_RECEIVED',
    payment: { ...renewal, value: 110 }, dateCreated: '2027-02-20 10:59:00' }));
  inbox.accept(receipt);
  assert.equal(await inbox.run(), 2);
  assert.deepEqual(await statement(), [original]);

  f.restart([]);
  f.setTime('2027-02-20T12:00:05Z');
  f.pay('pay_next', renewal);
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(receipt), false);
  assert.deepEqual((await statement()).map(row => [row.paymentId, row.trainerNetCents]), [['pay_next', 4800], ['pay_first', 4800]]);
});

for (const [lookup, eventType, heldStatus] of [
  ['unavailable', 'PAYMENT_REFUND_IN_PROGRESS', 'REFUND_IN_PROGRESS'],
  ['incomplete', 'PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED'],
]) {
  test(`a verified temporary reversal with an ${lookup} lookup holds a settled renewal and retries after restart`, async t => {
    const f = fixture(t);
    await f.create();
    f.pay();
    await f.confirmCheckout();
    f.setTime('2027-02-20T12:00:00Z');
    const paid = f.pay('pay_next', { dueDate: '2027-02-20', split: [{
      id: 'split_next', walletId: recipient, percentualValue: 50, totalValue: 48, status: 'DONE',
    }] });
    await f.send('PAYMENT_RECEIVED', { payment: paid }, '2027-02-20 10:00:00');
    const entries = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
    const [original, previous] = await entries();
    assert.deepEqual([original.trainerNetCents, previous.trainerNetCents], [4800, 4800]);
    const held = { ...paid, status: heldStatus };
    const notice = { id: 'evt_temporary_reversal', event: eventType, dateCreated: '2027-02-20 11:00:00', payment: held };
    if (lookup === 'unavailable') f.failLookup(true);
    else f.pay('pay_next', { ...held, customer: undefined, subscription: undefined });

    assert.equal((await f.postNotice(notice, 'wrong-token')).status, 401);
    assert.equal(await f.openInbox().run(), 0);
    assert.deepEqual(await entries(), [original, previous]);
    assert.equal((await f.postNotice(notice)).status, 200);
    let inbox = f.openInbox();
    assert.equal(await inbox.run(), 1);
    const expected = { ...original, trainerNetCents: null, issuerNetCents: null, issues: ['verification-pending'] };
    assert.deepEqual(await entries(), [expected, previous]);
    assert.equal(f.savedOrder().pendingChecks.pay_next.eventId, notice.id);

    f.restart([]);
    f.failLookup(false);
    inbox = f.openInbox();
    f.pay('pay_next', paid);
    const older = { ...notice, id: 'evt_older_temporary_reversal', dateCreated: '2027-02-20 10:59:00' };
    inbox.accept(normalizeAsaasWebhook(older));
    assert.equal(await inbox.run(), 1);
    assert.deepEqual(await entries(), [expected, previous]);
    assert.equal(f.savedOrder().pendingChecks.pay_next.eventId, notice.id);

    f.pay('pay_next', held);
    f.setTime('2027-02-20T12:00:05Z');
    assert.equal(await inbox.run(), 1);
    assert.equal(inbox.accept(normalizeAsaasWebhook(notice)), false);
    assert.equal(f.savedOrder().pendingChecks?.pay_next, undefined);
    const [confirmed, preserved] = await entries();
    assert.deepEqual([confirmed.status, confirmed.reportedSplitCents, confirmed.trainerNetCents, confirmed.issuerNetCents],
      [heldStatus, 4800, null, null]);
    assert.deepEqual(preserved, previous);
    assert.equal(f.requests.filter(({ method, pathname }) => method === 'POST' && pathname === '/checkouts').length, 1);
  });
}

test('missing and contradictory temporary reversal proofs do not withhold a paid split, and a disproved retry clears its own hold', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const entry = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const original = await entry();
  const held = { ...paid, status: 'REFUND_IN_PROGRESS' };
  const notice = (id, payment = held) => normalizeAsaasWebhook({
    id, event: 'PAYMENT_REFUND_IN_PROGRESS', dateCreated: '2027-01-20 11:00:00', payment,
  });
  f.pay('pay_first', { ...held, subscription: undefined });
  let inbox = f.openInbox();
  for (const [id, changes] of [
    ['missing', { externalReference: undefined, subscription: undefined }],
    ['wrong_subscription', { subscription: 'sub_other' }],
    ['wrong_amount', { value: 101 }],
    ['wrong_installment', { installment: 'installment_other' }],
    ['malformed_checkout', { checkoutSession: 42 }],
  ]) inbox.accept(notice('evt_' + id, { ...held, ...changes }));
  assert.equal(await inbox.run(), 5);
  assert.deepEqual(await entry(), original);

  const conflictingLookup = { ...held, customer: 'cus_other' };
  f.pay('pay_first', conflictingLookup);
  inbox.accept(notice('evt_directly_disproved'));
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(await entry(), original);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);

  f.failLookup(true);
  const temporary = notice('evt_missing_until_disproved');
  inbox.accept(temporary);
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.pay_first.eventId, temporary.id);
  assert.equal((await entry()).trainerNetCents, null);
  f.restart([]);
  f.failLookup(false);
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);
  assert.deepEqual(await entry(), original);
});

test('a temporary notice cannot displace a final refund awaiting verification', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const entry = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const refund = { ...paid, status: 'REFUNDED', split: [{ ...paid.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] };
  const notice = (id, event, time, payment) => normalizeAsaasWebhook({ id, event, dateCreated: '2027-01-20 ' + time, payment });
  const final = notice('evt_final_refund_wait', 'PAYMENT_REFUNDED', '11:00:00', refund);
  f.failLookup(true);
  let inbox = f.openInbox();
  inbox.accept(final);
  assert.equal(await inbox.run(), 1);
  const pending = f.savedOrder().pendingChecks.pay_first;
  assert.deepEqual(pending.finalRefund, { full: true });

  const held = { ...paid, status: 'REFUND_IN_PROGRESS' };
  inbox.accept(notice('evt_previous_hold', 'PAYMENT_REFUND_IN_PROGRESS', '10:59:00', held));
  inbox.accept(notice('evt_subsequent_hold', 'PAYMENT_REFUND_IN_PROGRESS', '11:01:00', held));
  assert.equal(await inbox.run(), 2);
  assert.deepEqual(f.savedOrder().pendingChecks.pay_first, pending);
  assert.equal((await entry()).trainerNetCents, null);

  f.restart([]);
  f.failLookup(false);
  f.pay('pay_first', refund);
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 2);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);
  const settled = await entry();
  assert.deepEqual([settled.status, settled.trainerNetCents, settled.customerRefundedCents], ['REFUNDED', 0, 10000]);
  assert.equal(inbox.accept(final), false);
});

test('a temporary reversal retry reconciles a complete final refund without another notice', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const entry = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  assert.equal((await entry()).trainerNetCents, 4800);
  const notice = normalizeAsaasWebhook({ id: 'evt_hold_until_full_refund', event: 'PAYMENT_REFUND_IN_PROGRESS',
    dateCreated: '2027-01-20 11:00:00', payment: { ...paid, status: 'REFUND_IN_PROGRESS' } });
  f.failLookup(true);
  let inbox = f.openInbox();
  inbox.accept(notice);
  assert.equal(await inbox.run(), 1);
  assert.equal((await entry()).trainerNetCents, null);

  f.restart([]);
  f.failLookup(false);
  const refunded = { ...paid, status: 'REFUNDED', split: [{ ...paid.split[0], status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] };
  f.pay('pay_first', { ...refunded, refunds: [{ status: 'DONE', value: 100 }] });
  f.setTime('2027-01-20T12:00:05Z');
  inbox = f.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.pay_first.eventId, notice.id);
  assert.equal((await entry()).status, 'RECEIVED');

  f.pay('pay_first', refunded);
  f.setTime('2027-01-20T12:00:15Z');
  assert.equal(await inbox.run(), 1);
  assert.equal(f.savedOrder().pendingChecks?.pay_first, undefined);
  const final = await entry();
  assert.deepEqual([final.status, final.trainerNetCents, final.customerRefundedCents, final.issues], ['REFUNDED', 0, 10000, []]);
  assert.equal(inbox.accept(notice), false);
});

test('read-only projections hide cached names from legacy orders with a missing account', async t => {
  const f = fixture(t);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  const before = f.savedOrder();
  const calls = f.requests.length;
  f.restart([], { providerAvailable: false });

  const restoreLearner = f.hideUser(learner);
  const statement = await f.call(trainer, 'GET', '/statement');
  assert.equal(statement.status, 200);
  assert.equal(statement.body.providerAvailable, false);
  assert.equal(statement.body.entries[0].learnerName, 'Conta indisponível');
  assert.equal(statement.body.entries[0].trainerNetCents, 4800);

  restoreLearner();
  f.hideUser(trainer);
  const order = await f.call(learner);
  assert.equal(order.status, 200);
  assert.equal(order.body.providerAvailable, false);
  assert.equal(order.body.orders[0].trainerName, 'Conta indisponível');
  assert.equal(order.body.orders[0].checkoutUrl, undefined);
  assert.deepEqual(f.savedOrder(), before);
  assert.equal(f.requests.length, calls);
});

test('the refund hold requires the reported cumulative partial refund amount', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const receiptFor = value => ({ ...paid, status: 'PARTIALLY_REFUNDED',
    refunds: [{ status: 'DONE', value, refundedSplits: [{ id: splitId, value: value / 2, done: true }] }] });
  const partial = receiptFor(20);
  const partialNotice = () => f.send('PAYMENT_PARTIALLY_REFUNDED', { payment: partial }, '2027-01-20 11:05:00', 'evt_partial');
  const row = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];

  f.pay('pay_first', receiptFor(10));
  await assert.rejects(partialNotice, /verification pending/);
  assert.equal((await row()).trainerNetCents, null);
  f.pay('pay_first', partial);
  await partialNotice();
  await partialNotice();
  const verified = await row();
  assert.deepEqual([verified.trainerNetCents, verified.customerRefundedCents, verified.issues], [3800, 2000, []]);
});

for (const full of [false, true]) {
  test(`the inbox waits for the split leg of a ${full ? 'full' : 'partial'} refund of a settled renewal`, async t => {
    const f = fixture(t);
    await f.create();
    f.pay();
    await f.confirmCheckout();
    f.setTime('2027-02-20T12:00:00Z');
    const renewalId = 'pay_renewal';
    const renewalSplitId = '00000000-0000-4000-8000-000000000004';
    const settled = f.pay(renewalId, { dueDate: '2027-02-20',
      split: [{ id: renewalSplitId, walletId: recipient, percentualValue: 50, totalValue: 48, status: 'DONE' }] });
    await f.send('PAYMENT_RECEIVED', { payment: settled }, '2027-02-20 09:00:00');
    const entries = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
    assert.deepEqual((await entries()).map(row => row.trainerNetCents), [4800, 4800]);

    const customerValue = full ? 100 : 20;
    const refund = (done, details = true) => ({ ...settled, status: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
      split: [{ ...settled.split[0], status: full && done ? 'REFUNDED' : 'DONE' }],
      refunds: [{ status: 'DONE', value: customerValue,
        ...(details && { refundedSplits: [{ id: renewalSplitId, value: full ? 48 : 10, done }] }) }] });
    const notice = (id, dateCreated = '2027-02-20 10:00:00') => normalizeAsaasWebhook({ id, dateCreated,
      event: full ? 'PAYMENT_REFUNDED' : 'PAYMENT_PARTIALLY_REFUNDED', payment: refund(true) });
    const original = notice('evt_renewal_refund');
    let inbox = f.openInbox();
    f.pay(renewalId, refund(false, false));
    assert.equal(inbox.accept(original), true);
    assert.equal(await inbox.run(), 1);
    const [pending, previous] = await entries();
    assert.equal(pending.trainerNetCents, null);
    assert.equal(pending.issuerNetCents, null);
    assert.ok(pending.issues.includes('verification-pending'));
    assert.equal(previous.trainerNetCents, 4800);

    // The customer refund is complete in both lookups. The split reversal is still in progress.
    f.pay(renewalId, refund(false));
    f.setTime('2027-02-20T12:00:05Z');
    assert.equal(await inbox.run(), 1);
    assert.deepEqual((await entries())[0], pending);
    f.restart([]);
    inbox = f.openInbox();
    f.setTime('2027-02-20T12:00:15Z');
    f.pay(renewalId, refund(true));
    assert.equal(await inbox.run(), 1);
    const [reconciled, originalCycle] = await entries();
    assert.deepEqual([reconciled.trainerNetCents, reconciled.issuerNetCents, reconciled.issues],
      full ? [0, -400, []] : [3800, 3800, []]);
    assert.deepEqual(originalCycle, previous);
    assert.equal(inbox.accept(original), false);
    assert.equal(await inbox.run(), 0);

    // A delayed notification must not replace the verified figures with an earlier response.
    f.pay(renewalId, refund(false));
    assert.equal(inbox.accept(notice('evt_earlier_refund', '2027-02-20 09:30:00')), true);
    assert.equal(await inbox.run(), 1);
    assert.deepEqual((await entries())[0], reconciled);
  });
}

test('a full refund before the split settles does not require a returned trainer transfer', async t => {
  const f = fixture(t);
  await f.create();
  const awaiting = f.pay('pay_first', { status: 'CONFIRMED',
    split: [{ id: splitId, walletId: recipient, percentualValue: 50, status: 'AWAITING_CREDIT' }] });
  await f.confirmCheckout();
  const refund = f.pay('pay_first', { ...awaiting, status: 'REFUNDED', split: [{ ...awaiting.split[0], status: 'CANCELLED' }],
    refunds: [{ status: 'DONE', value: 100 }] });
  const notice = () => f.send('PAYMENT_REFUNDED', { payment: refund }, '2027-01-20 11:00:00', 'evt_before_split');
  await notice();
  f.restart();
  await notice();
  const row = (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  assert.deepEqual([row.status, row.trainerNetCents, row.issuerNetCents, row.issues], ['REFUNDED', 0, -400, []]);
});

test('a partial refund paid only by the issuer preserves the verified trainer transfer', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const refund = f.pay('pay_first', { ...paid, status: 'PARTIALLY_REFUNDED',
    refunds: [{ status: 'DONE', value: 20, refundedSplits: [] }] });
  await f.send('PAYMENT_PARTIALLY_REFUNDED', { payment: refund }, '2027-01-20 11:00:00');
  const row = (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  assert.deepEqual([row.customerRefundedCents, row.trainerRefundedCents, row.trainerNetCents, row.issuerNetCents, row.issues],
    [2000, 0, 4800, 2800, []]);
});

test('settlement notice waits until the payment lookup exposes the split', async t => {
  const f = fixture(t);
  await f.create();
  const paid = f.pay();
  await f.confirmCheckout();
  const notice = () => f.send('PAYMENT_SPLIT_DONE', { payment: paid }, '2027-01-20 11:00:00', 'evt_waiting_split', { splitId });
  f.pay('pay_first', { split: [] });
  await assert.rejects(notice, /verification pending/);
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries[0].trainerNetCents, null);
  f.pay('pay_first', paid);
  await notice();
  assert.equal((await f.call(trainer, 'GET', '/statement')).body.entries[0].trainerNetCents, 4800);
});

test('a paid checkout resumes after restart using the same charge, including old paid orders', async t => {
  for (const legacy of [false, true]) {
    const f = fixture(t);
    await f.create();
    await assert.rejects(f.confirmCheckout(), /verification pending/);
    assert.equal((await f.call(learner)).body.orders[0].status, 'pending');
    if (legacy) f.seedLegacyPaidCheckout();
    f.pay();
    f.restart([]);
    await f.retryPaymentChecks();
    const entry = (await f.call(trainer, 'GET', '/statement')).body.entries;
    assert.deepEqual(entry.map(row => [row.paymentId, row.trainerNetCents]), [['pay_first', 4800]]);
    assert.equal((await f.call(learner)).body.orders[0].status, 'active');
    const lookups = f.requests.length;
    await f.retryPaymentChecks();
    assert.equal(f.requests.length, lookups);
  }
});

test('a split-only settlement verifies stale payment details and resumes the original notice after restart', async t => {
  const f = fixture(t);
  await f.create();
  const payment = f.pay('pay_first', { status: 'CONFIRMED',
    split: [{ id: splitId, walletId: recipient, percentualValue: 50, status: 'AWAITING_CREDIT' }],
  });
  await f.confirmCheckout();
  const notice = () => f.send('PAYMENT_SPLIT_DONE', { payment }, '2027-01-20 11:00:00', 'evt_paid_split', { splitId });
  const readStatement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const splitLookups = () => f.requests.filter(({ pathname }) => pathname.startsWith('/payments/splits/paid/'));
  await assert.rejects(notice, /verification pending/);
  assert.equal(splitLookups().length, 1);
  assert.equal((await readStatement()).trainerNetCents, null);

  f.setPaidSplit({ id: splitId, walletId: recipient, percentualValue: 50, status: 'DONE', totalValue: 48,
    payment: { id: payment.id, externalReference: f.orderId } });
  f.restart([]);
  await f.retryPaymentChecks();
  assert.equal(splitLookups().length, 2);
  await notice();
  assert.equal(splitLookups().length, 2);
  const row = await readStatement();
  assert.deepEqual([row.splitStatus, row.reportedSplitCents, row.trainerNetCents, row.issues], ['DONE', 4800, null, []]);

  // The payment lookup can continue reporting the old split status after the paid split confirmed it.
  const received = f.pay('pay_first', { ...payment, status: 'RECEIVED' });
  await f.send('PAYMENT_RECEIVED', { payment: received }, '2027-01-20 11:01:00');
  const settled = await readStatement();
  assert.deepEqual([settled.splitStatus, settled.trainerNetCents, settled.issuerNetCents], ['DONE', 4800, 4800]);

  const refunded = f.pay('pay_first', { ...received, status: 'REFUNDED',
    split: [{ ...payment.split[0], totalValue: 48, status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }],
  });
  await f.send('PAYMENT_REFUNDED', { payment: refunded }, '2027-01-20 11:04:00');
  f.pay('pay_first', received);
  await f.send('PAYMENT_SPLIT_DONE', { payment: received }, '2027-01-20 11:02:00', 'evt_earlier_split', { splitId });
  assert.equal((await readStatement()).trainerNetCents, 0);
  assert.equal(splitLookups().length, 2);
});

test('an older payment update preserves the verified split across restart while the payment detail catches up', async t => {
  const f = fixture(t);
  await f.create();
  const pendingSplit = { id: splitId, walletId: recipient, percentualValue: 50, status: 'AWAITING_CREDIT' };
  const payment = f.pay('pay_first', { split: [pendingSplit] });
  await f.confirmCheckout();
  f.setPaidSplit({ ...pendingSplit, status: 'DONE', totalValue: 48,
    payment: { id: payment.id, externalReference: f.orderId } });
  await f.send('PAYMENT_SPLIT_DONE', { payment }, '2027-01-20 11:00:00', 'evt_original_paid_split', { splitId });
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const settled = await statement();
  assert.deepEqual([settled.splitStatus, settled.trainerNetCents, settled.issuerNetCents], ['DONE', 4800, 4800]);

  const update = normalizeAsaasWebhook({ id: 'evt_older_payment_update', event: 'PAYMENT_UPDATED',
    dateCreated: '2027-01-20 08:59:00', payment: { ...payment, status: 'PENDING' } });
  const inbox = f.openInbox();
  assert.equal(inbox.accept(update), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(update), false);
  f.restart([]);
  assert.deepEqual(await statement(), settled);

  const settledPayment = f.pay('pay_first', { ...payment, split: [{ ...pendingSplit, status: 'DONE', totalValue: 48 }] });
  await f.retryPaymentChecks();
  assert.deepEqual(await statement(), settled);

  const blocked = f.pay('pay_first', { ...payment, split: [{ ...pendingSplit, status: 'BLOCKED_BY_VALUE_DIVERGENCE' }] });
  await f.send('PAYMENT_UPDATED', { payment: blocked }, '2027-01-20 10:00:00');
  assert.deepEqual([(await statement()).splitStatus, (await statement()).trainerNetCents], ['BLOCKED_BY_VALUE_DIVERGENCE', null]);
  f.pay('pay_first', settledPayment);
  await f.send('PAYMENT_SPLIT_DONE', { payment: settledPayment }, '2027-01-20 11:15:00', 'evt_split_unblocked', { splitId });
  assert.deepEqual(await statement(), settled);

  const partiallyRefunded = f.pay('pay_first', { ...settledPayment, status: 'PARTIALLY_REFUNDED',
    refunds: [{ status: 'DONE', value: 20, refundedSplits: [{ id: splitId, value: 10, done: true }] }] });
  await f.send('PAYMENT_UPDATED', { payment: partiallyRefunded }, '2027-01-20 11:10:00');
  const row = await statement();
  assert.deepEqual([row.status, row.splitStatus, row.trainerNetCents, row.issuerNetCents], ['PARTIALLY_REFUNDED', 'DONE', 3800, 3800]);
});

test('a paid split with a different charge, wallet, rule or amount never settles the statement', async t => {
  const f = fixture(t);
  await f.create();
  const payment = f.pay('pay_first', { split: [] });
  await f.confirmCheckout();
  const getRow = async () => (await f.call(trainer, 'GET', '/statement')).body.entries[0];
  const notice = () => f.send('PAYMENT_SPLIT_DONE', { payment }, '2027-01-20 11:00:00', 'evt_mismatch_split', { splitId });
  const valid = { id: splitId, walletId: recipient, percentualValue: 50, status: 'DONE', totalValue: 48,
    payment: { id: payment.id, externalReference: f.orderId } };
  for (const mismatch of [
    { payment: { id: 'pay_other', externalReference: f.orderId } },
    { payment: { id: payment.id, externalReference: 'personal_split_other' } },
    { walletId: issuer }, { percentualValue: 25 }, { totalValue: 47.99 }, { status: 'PROCESSING' },
  ]) {
    f.setPaidSplit({ ...valid, ...mismatch });
    await assert.rejects(notice, /verification pending/);
    const row = await getRow();
    assert.equal(row.splitStatus, null);
    assert.equal(row.trainerNetCents, null);
    assert.ok(row.issues.includes('verification-pending'));
  }
  f.setPaidSplit(valid);
  await notice();
  assert.equal((await getRow()).trainerNetCents, 4800);
});

test('losing the original relationship during provider creation hides the checkout and triggers cancellation', async t => {
  const f = fixture(t);
  f.setCheckoutWait(async () => f.replaceLink());
  const result = await f.create();
  assert.equal(result.body.orders[0].status, 'cancelled');
  assert.equal(result.body.orders[0].checkoutUrl, undefined);
  assert.ok(f.requests.some(item => item.method === 'POST' && item.pathname === '/checkouts/' + checkoutId + '/cancel'));
});

test('a verified subscription with a missing recurring split is cancelled and retains the reviewed receipt', async t => {
  const f = fixture(t);
  await f.create();
  f.pay();
  f.setTemplate([]);
  await f.confirmCheckout();
  assert.ok(f.requests.some(item => item.method === 'DELETE' && item.pathname === '/subscriptions/' + subscriptionId));
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
  const [entry] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.ok(entry.issues.includes('subscription-split-mismatch'));
});

test('the first checkout stops a recurring split explicitly disabled without a reason', async t => {
  const f = fixture(t);
  await f.create();
  f.pay();
  f.setTemplate([{ walletId: recipient, percentualValue: 50, status: 'DISABLED' }]);
  await f.confirmCheckout();
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
  assert.equal(f.requests.filter(item => item.method === 'DELETE').length, 1);
  const [entry] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.deepEqual([entry.status, entry.splitStatus, entry.trainerNetCents, entry.issuerNetCents], ['RECEIVED', 'DONE', 4800, 4800]);
  assert.ok(entry.issues.includes('subscription-split-mismatch'));
});

const splitSubscriptionNotice = (f, event, id, dateCreated, subscription = {}) => normalizeAsaasWebhook({
  event, id, dateCreated, subscription: { id: subscriptionId, externalReference: f.orderId, ...subscription },
});

test('a temporary split divergence keeps the Personal recurrence available for correction after restart', async t => {
  const f = fixture(t);
  const template = { walletId: recipient, percentualValue: 50, status: 'ACTIVE' };
  f.setTemplate([template]);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  const getOrder = async () => (await f.call(learner)).body.orders[0];
  const statement = async () => (await f.call(trainer, 'GET', '/statement')).body.entries;
  const [first] = await statement();
  const deletes = () => f.requests.filter(row => row.method === 'DELETE').length;
  assert.equal(first.trainerNetCents, 4800);

  const blockedTemplate = { ...template, status: 'DISABLED', disabledReason: 'VALUE_DIVERGENCE' };
  f.setTemplate([blockedTemplate]);
  const block = splitSubscriptionNotice(f, 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK', 'temporary_block', '2027-01-20 10:00:00');
  const inbox = f.openInbox();
  assert.equal(inbox.accept(block), true);
  assert.equal(await inbox.run(), 1);
  assert.equal((await getOrder()).status, 'suspended');
  assert.equal((await getOrder()).canCancel, true);
  assert.equal(deletes(), 0);
  assert.deepEqual(await statement(), [first]);

  f.restart([]);
  assert.equal((await getOrder()).status, 'suspended');
  f.setTemplate(undefined);
  await f.send('SUBSCRIPTION_UPDATED', { subscription: { id: subscriptionId } }, '2027-01-20 10:05:00');
  assert.equal((await getOrder()).status, 'suspended');
  assert.equal(deletes(), 0);

  const unexpectedPayment = f.pay('pay_next', { dueDate: '2027-02-20', split: [{
    id: 'split_next', walletId: issuer, percentualValue: 50, totalValue: 48, status: 'DONE',
  }] });
  await f.send('PAYMENT_RECEIVED', { payment: unexpectedPayment }, '2027-01-20 10:15:00');
  assert.equal((await statement())[0].trainerNetCents, null);

  f.setTemplate([template]);
  const recovered = f.openInbox();
  const regularized = splitSubscriptionNotice(f, 'SUBSCRIPTION_UPDATED', 'regularized_template', '2027-01-20 11:00:00');
  assert.equal(recovered.accept(regularized), true);
  assert.equal(await recovered.run(), 1);
  assert.equal((await getOrder()).status, 'active');
  assert.equal(recovered.accept(block), false);
  const earlier = splitSubscriptionNotice(f, 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK', 'delayed_block', '2027-01-20 10:30:00');
  assert.equal(recovered.accept(earlier), true);
  assert.equal(await recovered.run(), 1);
  assert.equal((await getOrder()).status, 'active');

  const lateFinish = splitSubscriptionNotice(f, 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED', 'late_finish', '2027-01-20 11:30:00');
  assert.equal(recovered.accept(lateFinish), true);
  assert.equal(await recovered.run(), 1);
  assert.equal((await getOrder()).status, 'active');
  f.setTime('2027-01-20T12:00:05Z');
  assert.equal(await recovered.run(), 0);

  const renewal = f.pay('pay_next', { ...unexpectedPayment, split: [{ ...unexpectedPayment.split[0], walletId: recipient }] });
  await f.send('PAYMENT_SPLIT_DONE', { payment: renewal }, '2027-02-20 11:00:00', 'verified_next_split', { splitId: 'split_next' });
  assert.deepEqual((await statement()).map(row => [row.paymentId, row.trainerNetCents]), [['pay_next', 4800], ['pay_first', 4800]]);
  assert.equal(deletes(), 0);
});

test('expiry of a split divergence block stops the recurrence only after a matching disabled split is verified', async t => {
  const f = fixture(t);
  const template = { walletId: recipient, percentualValue: 50, status: 'ACTIVE' };
  f.setTemplate([template]);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  const getOrder = async () => (await f.call(learner)).body.orders[0];
  const deletes = () => f.requests.filter(row => row.method === 'DELETE').length;

  const disabled = { ...template, status: 'DISABLED', disabledReason: 'VALUE_DIVERGENCE' };
  f.setTemplate([disabled]);
  const inbox = f.openInbox();
  inbox.accept(splitSubscriptionNotice(f, 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK', 'block_before_expiry', '2027-01-20 10:00:00'));
  assert.equal(await inbox.run(), 1);
  assert.equal((await getOrder()).status, 'suspended');

  f.setTemplate(undefined);
  f.setTime('2027-01-22T12:00:00Z');
  const expiry = splitSubscriptionNotice(f, 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED', 'temporary_block_expired', '2027-01-22 10:00:00');
  assert.equal(inbox.accept(expiry), true);
  assert.equal(await inbox.run(), 1);
  assert.equal((await getOrder()).status, 'suspended');
  assert.equal(deletes(), 0);

  f.restart([]);
  f.setTemplate([{ ...disabled, walletId: issuer }]);
  f.setTime('2027-01-22T12:00:05Z');
  const recovered = f.openInbox();
  assert.equal(await recovered.run(), 1);
  assert.equal((await getOrder()).status, 'suspended');
  assert.equal(deletes(), 0);

  f.setTemplate([disabled]);
  f.setTime('2027-01-22T12:00:15Z');
  assert.equal(await recovered.run(), 1);
  assert.equal((await getOrder()).status, 'cancelled');
  assert.equal(deletes(), 1);
  assert.equal(recovered.accept(expiry), false);
  const [first] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.equal(first.trainerNetCents, 4800);
});

test('a split disablement notice consults the current bound subscription and retries without replacing settled amounts', async t => {
  const f = fixture(t);
  const template = { walletId: recipient, percentualValue: 50, status: 'ACTIVE' };
  f.setTemplate([template]);
  await f.create();
  f.pay();
  await f.confirmCheckout();
  const notice = (id = subscriptionId, eventId) => f.send('SUBSCRIPTION_SPLIT_DISABLED', {
    subscription: { id, status: 'ACTIVE', externalReference: f.orderId, split: [{ ...template, status: 'DISABLED' }] },
  }, undefined, eventId);
  const deleteRequests = () => f.requests.filter(item => item.method === 'DELETE').length;
  const read = f.requests.length;
  await notice('sub_unrelated');
  assert.equal(f.requests.length, read);
  await notice();
  assert.equal(deleteRequests(), 0);
  assert.equal((await f.call(learner)).body.orders[0].status, 'active');

  f.setTemplate([{ ...template, status: 'DISABLED' }]);
  f.failCancel(true);
  const confirmDisablement = () => notice(subscriptionId, 'evt_disabled_retry');
  await assert.rejects(confirmDisablement, /Asaas Sandbox refused/);
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelling');

  f.restart();
  f.failCancel(false);
  await confirmDisablement();
  await confirmDisablement();
  assert.equal(deleteRequests(), 2);
  assert.equal((await f.call(learner)).body.orders[0].status, 'cancelled');
  const [entry] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.deepEqual([entry.status, entry.splitStatus, entry.trainerNetCents, entry.issuerNetCents], ['RECEIVED', 'DONE', 4800, 4800]);
  assert.ok(entry.issues.includes('subscription-split-mismatch'));

  const refund = f.pay('pay_first', { status: 'REFUNDED',
    split: [{ id: splitId, walletId: recipient, percentualValue: 50, totalValue: 48, status: 'REFUNDED' }],
    refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] });
  await f.send('PAYMENT_REFUNDED', { payment: refund }, '2027-01-20 11:00:00');
  const [reversed] = (await f.call(trainer, 'GET', '/statement')).body.entries;
  assert.deepEqual([reversed.status, reversed.trainerNetCents, reversed.issuerNetCents], ['REFUNDED', 0, -400]);
});
