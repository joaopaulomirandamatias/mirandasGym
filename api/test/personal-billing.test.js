import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { personalBillingConfig } from '../billing/config.js';
import { createPersonalBilling } from '../billing/routes.js';
import { billingCycle } from '../billing/store.js';
import { createOrgStore } from '../trainers/org-store.js';
import { personalBuddyAccess } from '../coach/buddy/personal-access.js';
import { createPermissions } from '../permissions.js';
import { eventually, pendingAsaasEvents } from './helpers.mjs';

const card = 'CREDIT_CARD';
const uid = 'u_personal';
const plans = [{ id: 'starter', label: 'Sandbox 2 vagas', seats: 2, amountCents: 990 }];
const when = input => Date.parse(input);

function fixture(t, catalog = plans, accounts = [uid]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-billing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = when('2026-01-31T13:00:00Z');
  const file = path.join(dir, 'billing.json');
  let current, checkout, cancelWait, checkoutCancelWait, createWait;
  const payments = new Map();
  const subs = new Map();
  const createCalls = [];
  const cancelCalls = [];
  const checkoutCancelCalls = [];
  const subscriptionLookups = [];
  const mock = {
    verifyWebhookToken: token => token === 'test-webhook',
    listCheckoutPayments: async id => [...payments.values()].filter(payment => payment.checkoutId === id),
    lookupPayment: async id => payments.get(id) || null,
    lookupSubscription: async id => {
      subscriptionLookups.push(id);
      return subs.get(id) || null;
    },
    cancelSubscription: async id => {
      cancelCalls.push(id);
      if (cancelWait) await cancelWait();
      subs.delete(id);
    },
    cancelCheckout: async id => {
      checkoutCancelCalls.push(id);
      return checkoutCancelWait ? checkoutCancelWait(id) : { id, status: 'CANCELED' };
    },
    createCheckout: async input => {
      checkout = { id: 'checkout_test', reference: input.reference };
      createCalls.push(input);
      if (createWait) await createWait();
      return { id: checkout.id, url: 'https://sandbox.asaas.com/checkoutSession/show?id=checkout_test' };
    }
  };
  const org = createOrgStore({ now: () => time, billingSeat: id => current.seatPlan(id) });
  org.setFreeTrainer(uid, true);
  org.setFreeTrainer('u_other', true);
  const cfg = { accounts: new Set(accounts), catalog, returnUrl: 'https://budboost.test/#/trainer/billing' };
  const boot = (options = {}) => {
    current?.stop();
    current = createPersonalBilling({
      cfg, webhookCfg: cfg,
      file, canTrain: org.isFreeTrainer, now: () => time, provider: mock,
      readSession: req => req.user && { id: req.user }, readBody: async req => req.body,
      json: (res, status, body, headers) => Object.assign(res, { status, body, headers }), ...options,
    });
  };
  boot();
  t.after(() => current.stop());
  async function call(pathKey, { user = uid, body, token = null } = {}) {
    const result = {};
    await current.routes[pathKey]({ user, body, headers: { 'asaas-access-token': token } }, result);
    return result;
  }
  const start = (user = uid) => call('POST /api/billing/personal', { user, body: { planId: plans[0].id } });
  const status = (user = uid) => call('GET /api/billing/personal', { user });
  const cancel = (orderId, user = uid, body = { orderId }) => call('POST /api/billing/personal/cancel', { user, body });
  const cancelCheckout = (orderId, user = uid, body = { orderId }) =>
    call('POST /api/billing/personal/checkout/cancel', { user, body });
  function event(type, id, resource, row, token = 'test-webhook', dateCreated) {
    return call('POST /api/billing/asaas/webhook', { token, body: { event: type, id, dateCreated, [resource]: row } });
  }
  function payment(id, values = {}) {
    payments.set(id, {
      id, subscriptionId: 'sub_test', checkoutId: null, status: 'CONFIRMED',
      dueDate: '2026-01-31', amountCents: plans[0].amountCents, billingType: card, refundedAmountCents: 0,
      ...values
    });
    return payments.get(id);
  }
  function subscription(values = {}) {
    subs.set('sub_test', { id: 'sub_test', amountCents: plans[0].amountCents, cycle: 'MONTHLY', billingType: card, status: 'ACTIVE', ...values });
  }
  const pay = (type, id, paymentId, fields = {}, dateCreated) =>
    event(type, id, 'payment', { id: paymentId, subscription: 'sub_test', ...fields }, undefined, dateCreated);
  return { start, status, cancel, cancelCheckout, pay, event, payment, subscription, org, mock, boot, file,
    createCalls, cancelCalls, checkoutCancelCalls, subscriptionLookups,
    seatPlan: id => current.seatPlan(id), testAccount: id => current.testAccount(id),
    ownsRenewal: id => current.ownsRenewal(id), ownsCheckout: id => current.ownsCheckout(id), removeUser: id => current.removeUser(id),
    retryPendingCheckouts: () => current.retryPendingCheckouts(),
    setCancelWait(handler) { cancelWait = handler; },
    setCheckoutCancelWait(handler) { checkoutCancelWait = handler; },
    setCreateWait(handler) { createWait = handler; },
    checkout: () => ({ id: checkout.id, externalReference: checkout.reference, chargeTypes: ['RECURRENT'] }),
    now: () => time,
    setTime: input => { time = when(input); } };
}

test('sandbox requires an explicit allowlist, a bounded catalog and secure return site', () => {
  assert.equal(personalBillingConfig({}, 'https://budboost.test'), null);
  const env = {
    ASAAS_PERSONAL_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'test',
    ASAAS_SANDBOX_WEBHOOK_TOKEN: 'test'.repeat(8), ASAAS_PERSONAL_SANDBOX_ACCOUNTS: uid,
    ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify(plans)
  };
  const cfg = personalBillingConfig(env, 'https://budboost.test');
  assert.deepEqual(cfg.catalog, plans);
  assert.ok(cfg.accounts.has(uid));
  assert.throws(() => personalBillingConfig(env, 'http://budboost.test'));
  assert.throws(() => personalBillingConfig({ ...env, ASAAS_PERSONAL_SANDBOX_ACCOUNTS: '' }, 'https://budboost.test'));
  assert.throws(() => personalBillingConfig({ ...env, ASAAS_PERSONAL_SANDBOX_PLANS: '[{}]' }, 'https://budboost.test'));
  const creditPlan = buddyCredits => JSON.stringify([{ ...plans[0], buddyCredits }]);
  const cfgWithCredits = value => personalBillingConfig({ ...env, ASAAS_PERSONAL_SANDBOX_PLANS: creditPlan(value) }, 'https://budboost.test');
  assert.equal(cfgWithCredits(20).catalog[0].buddyCredits, 20);
  assert.throws(() => cfgWithCredits(0));
  assert.throws(() => cfgWithCredits(100001));
  assert.throws(() => cfgWithCredits('20'));
  assert.equal(billingCycle('2026-02-31'), null);
  assert.equal(billingCycle('2026-01-31').expiresAt, when('2026-02-28T03:00:00Z'));
  assert.equal(billingCycle('2026-02-28', 31).expiresAt, when('2026-03-31T03:00:00Z'));
});

test('only a confirmed paid Personal cycle and an active private link provide Buddy credits', async t => {
  const f = fixture(t, [{ ...plans[0], buddyCredits: 20 }], [uid, 'student']);
  const access = personalBuddyAccess(f, f.org);
  await f.start();
  assert.equal(access.ownerCycle(uid), null);
  const checkout = f.checkout();
  f.subscription();
  f.payment('initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'confirmed', 'checkout', checkout);
  assert.equal(access.ownerCycle(uid).buddyCredits, 20);
  assert.equal(access.ownerCycle('u_other'), null);
  const { row } = f.org.createCode({ ownerId: uid });
  const { grant } = f.org.connect({ memberId: 'student', code: row, scopes: { plans: 'view' } });
  assert.equal(access.memberCycle('student'), null);
  f.org.answer(uid, grant.id, true);
  const cycle = access.memberCycle('student');
  assert.equal(cycle.ownerId, uid);
  assert.equal(cycle.buddyCredits, 20);
  assert.equal(cycle.grantId, grant.id);
  assert.deepEqual(access.personalMembers(uid), [{ uid: 'student', grantId: grant.id }]);
  const otherCode = f.org.createCode({ ownerId: uid }).row;
  const outsider = f.org.connect({ memberId: 'outsider', code: otherCode, scopes: { plans: 'view' } }).grant;
  f.org.answer(uid, outsider.id, true);
  assert.equal(access.memberCycle('outsider'), null, 'outside the sandbox allowlist even with an active seat');
  assert.equal((await f.status('student')).status, 404, 'a student allowed to spend credits cannot start a checkout');
  f.boot({ cfg: null });
  assert.equal(f.org.trainerSeats(uid).limit, 2);
  assert.equal((await f.status()).body.plan.buddyCredits, undefined);
  assert.equal(access.ownerCycle(uid), null);
  assert.equal(access.memberCycle('student'), null);
  f.boot({ cfg: null, pilotAccounts: new Set([uid, 'student', 'u_other']) });
  assert.equal(access.ownerCycle(uid).buddyCredits, 20);
  assert.deepEqual(access.memberCycle('student'), cycle);
  assert.equal(f.seatPlan('u_other'), null, 'a sandbox participant without a managed cycle keeps the legacy arrangement');
  f.boot();
  f.payment('initial', { checkoutId: checkout.id, status: 'REFUND_IN_PROGRESS' });
  await f.pay('PAYMENT_REFUND_IN_PROGRESS', 'refund', 'initial');
  assert.equal(access.memberCycle('student'), null);
  assert.equal(access.ownerCycle(uid), null);
  assert.equal(f.org.grant(grant.id).status, 'active');
  f.payment('initial', { checkoutId: checkout.id, status: 'RECEIVED' });
  await f.pay('PAYMENT_REFUND_DENIED', 'reconciled', 'initial');
  assert.deepEqual(access.memberCycle('student'), cycle);
  f.org.endGrant(grant.id, 'member');
  assert.equal(access.memberCycle('student'), null);
  assert.deepEqual(access.personalMembers(uid), []);
  const { grantId, ...ownerCycle } = cycle;
  assert.deepEqual(access.ownerCycle(uid), ownerCycle);
});

test('a checkout payment already refunded in its detail never activates the Personal cycle', async t => {
  const f = fixture(t, [{ ...plans[0], buddyCredits: 20 }]);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  const listed = f.payment('initial', { checkoutId: checkout.id });
  f.mock.lookupPayment = async () => ({ ...listed, status: 'REFUNDED' });

  assert.equal((await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout)).status, 200);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal(personalBuddyAccess(f, f.org).ownerCycle(uid), null);
  const journal = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(journal.orders[0].payments.map(({ id, paid, status }) => [id, paid, status]),
    [['initial', false, 'refunded']]);
});

for (const directFirst of [false, true]) {
  test(`a ${directFirst ? 'payment' : 'checkout'} notice cannot choose between competing Personal charges`, async t => {
    const f = fixture(t);
    await f.start();
    const checkout = f.checkout();
    const detail = id => f.pay('PAYMENT_RECEIVED', 'direct-first-payment', id, { checkoutSession: checkout.id });
    const paid = () => f.event('CHECKOUT_PAID', 'checkout-paid-event', 'checkout', checkout);
    const journal = () => JSON.parse(fs.readFileSync(f.file, 'utf8'));
    f.subscription();
    f.payment('pay_original', { checkoutId: checkout.id });
    f.payment('pay_competing', { checkoutId: checkout.id });
    const list = f.mock.listCheckoutPayments;
    f.mock.listCheckoutPayments = async id => (await list(id)).map(payment =>
      payment.id === 'pay_competing' ? { ...payment, status: 'PENDING' } : payment);

    assert.equal((await (directFirst ? detail('pay_original') : paid())).status, 503);
    assert.equal((await (directFirst ? paid() : detail('pay_original'))).status, 503);
    assert.equal(f.seatPlan(uid).limit, 0);
    assert.equal(journal().orders[0].checkoutPaid, true);
    assert.deepEqual(journal().orders[0].payments, []);
    assert.deepEqual(journal().events, []);
    assert.equal((await f.start()).status, 409);
    assert.equal((await f.cancelCheckout(checkout.externalReference)).status, 409);

    f.boot({ cfg: null });
    const lookup = f.mock.lookupPayment;
    f.mock.lookupPayment = async id => {
      if (id === 'pay_competing') throw new Error('temporary lookup failure');
      return lookup(id);
    };
    await f.retryPendingCheckouts();
    assert.equal((await f.status()).body.plan.limit, 0, 'the other candidate must be verified');
    f.mock.lookupPayment = lookup;
    f.payment('pay_competing', { checkoutId: checkout.id, status: 'PENDING' });
    await f.retryPendingCheckouts();
    assert.equal((await f.status()).body.plan.limit, 0, 'canonical pending evidence also holds the checkout');
    f.payment('pay_competing', { checkoutId: checkout.id, subscriptionId: null });
    await f.retryPendingCheckouts();
    assert.equal((await f.status()).body.plan.limit, 0, 'incomplete evidence holds the checkout');

    f.payment('pay_competing', { checkoutId: checkout.id, amountCents: 1490 });
    await f.retryPendingCheckouts();
    assert.equal(f.seatPlan(uid).limit, 2);
    assert.deepEqual(journal().orders[0].payments.map(({ id }) => id), ['pay_original']);
    assert.equal((await paid()).status, 200);
    assert.equal((await detail('pay_original')).status, 200);
    assert.deepEqual(journal().orders[0].payments.map(({ id }) => id), ['pay_original']);
    assert.deepEqual(f.cancelCalls, []);
  });
}

test('a directly confirmed payment can fill an incomplete checkout list while installments cannot bind', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  const detail = (id, notice) => f.pay('PAYMENT_RECEIVED', notice, id, { checkoutSession: checkout.id });
  f.subscription();
  f.payment('pay_installments', { checkoutId: checkout.id, installmentLinked: true });
  assert.equal((await detail('pay_installments', 'installment-notice')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 0);

  const lookupList = f.mock.listCheckoutPayments;
  f.payment('pay_direct', { checkoutId: checkout.id });
  f.mock.listCheckoutPayments = async id => (await lookupList(id)).filter(payment => payment.id !== 'pay_direct');
  assert.equal((await detail('pay_direct', 'recurring-notice')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 2);
  const journal = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(journal.orders[0].payments.map(({ id }) => id), ['pay_direct']);
});

test('overdue and adverse notices cannot bypass selection before the first Personal grant', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  const notice = (type, id) => f.pay(type, id, 'pay_original', { checkoutSession: checkout.id });
  const confirmed = (id, fields = {}) => f.payment(id, { checkoutId: checkout.id, ...fields });
  const order = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0];
  f.subscription();
  confirmed('pay_original', { status: 'PENDING' });
  assert.equal((await notice('PAYMENT_OVERDUE', 'pending-detail')).status, 200);
  assert.deepEqual(order().payments, []);

  confirmed('pay_original');
  confirmed('pay_competing');
  assert.equal((await notice('PAYMENT_OVERDUE', 'already-confirmed-detail')).status, 503);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal(order().subscriptionId, undefined);

  confirmed('pay_original', { status: 'REFUND_IN_PROGRESS' });
  assert.equal((await notice('PAYMENT_REFUND_IN_PROGRESS', 'refund-hold')).status, 200);
  assert.equal(order().subscriptionId, 'sub_test');
  assert.equal(order().payments[0].status, 'suspended');
  f.boot();
  confirmed('pay_original');
  assert.equal((await notice('PAYMENT_REFUND_DENIED', 'resume-grant')).status, 503);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal(order().payments[0].status, 'suspended');
  confirmed('pay_competing', { amountCents: 1990 });
  assert.equal((await notice('PAYMENT_REFUND_DENIED', 'resume-grant')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 2);
  assert.equal(order().payments[0].status, 'paid');
});

test('a replaced checkout offer cannot be resumed at stale terms', async t => {
  const f = fixture(t);
  const original = (await f.start()).body.checkout;
  assert.equal(typeof original.url, 'string');
  const cfg = { accounts: new Set([uid]), returnUrl: 'https://budboost.test/#/trainer/billing' };
  for (const offer of [null, { amountCents: 1990 }, { seats: 3 }, { buddyCredits: 20 }]) {
    f.boot({ cfg: { ...cfg, catalog: offer ? [{ ...plans[0], ...offer }] : [{ ...plans[0], id: 'new' }] } });
    const status = (await f.status()).body;
    assert.deepEqual(status.checkout, { orderId: original.orderId, planId: plans[0].id, status: 'ready', canCancel: true });
    assert.equal(status.canStartCheckout, false);
    assert.equal((await f.start()).status, offer ? 409 : 400);
    assert.equal(f.createCalls.length, 1);
  }
  f.boot({ cfg: { ...cfg, catalog: [{ ...plans[0], label: 'Novo nome' }] } });
  assert.equal((await f.start()).body.checkout.url, original.url);
  assert.equal((await f.cancelCheckout(original.orderId)).status, 200);
});

test('an authenticated active checkout recovers the original link after creation times out', async t => {
  const f = fixture(t);
  f.setCreateWait(() => { throw new Error('lost checkout response'); });
  assert.equal((await f.start()).status, 503);
  assert.equal((await f.start()).status, 409);
  const active = { ...f.checkout(), status: 'ACTIVE' };
  const notice = (id, checkout = active, token) => f.event('CHECKOUT_CREATED', id, 'checkout', checkout, token);
  assert.equal((await notice('wrong-token', active, 'other-token')).status, 401);
  for (const [name, differences] of [
    ['wrong-reference', { externalReference: 'another-order' }],
    ['wrong-mode', { chargeTypes: ['DETACHED'] }],
    ['wrong-state', { status: 'PAID' }],
    ['missing-mode', { chargeTypes: [] }],
    ['missing-status', { status: undefined }],
  ]) {
    await notice(name, { ...active, ...differences });
    assert.equal((await f.status()).body.checkout.url, undefined);
  }

  assert.equal((await notice('verified-active')).status, 200);
  f.boot();
  assert.equal((await notice('verified-active')).status, 200);
  const resumed = await f.start();
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.checkout.orderId, active.externalReference);
  assert.equal(resumed.body.checkout.status, 'ready');
  assert.equal(resumed.body.checkout.url, `https://sandbox.asaas.com/checkoutSession/show?id=${active.id}`);
  assert.equal(resumed.body.plan.limit, 0);
  assert.equal((await f.status('u_other')).status, 404);
  assert.equal(f.createCalls.length, 1);

  const cancelled = await f.cancelCheckout(active.externalReference);
  assert.equal(cancelled.status, 200);
  assert.equal((await notice('active-after-cancellation')).status, 200);
  const { checkout } = (await f.status()).body;
  assert.equal(checkout.status, 'cancelled');
  assert.equal(checkout.url, undefined);
});

test('an active notice after the checkout window keeps the Personal order in reconciliation', async t => {
  const f = fixture(t);
  f.setCreateWait(() => { throw new Error('lost checkout response'); });
  assert.equal((await f.start()).status, 503);
  f.setTime('2026-01-31T13:23:00Z');
  assert.equal((await f.event('CHECKOUT_CREATED', 'late-active', 'checkout', { ...f.checkout(), status: 'ACTIVE' })).status, 200);
  const { checkout } = (await f.status()).body;
  assert.equal(checkout.status, 'reconciling');
  assert.equal(checkout.url, undefined);
  assert.equal((await f.start()).status, 409);
  assert.equal(f.createCalls.length, 1);
});

test('a recognizable first payment waits for canonical checkout and subscription linkage', async t => {
  const f = fixture(t);
  await f.start();
  const { id: checkoutId } = f.checkout();
  f.subscription();
  const notice = () => f.pay('PAYMENT_CONFIRMED', 'first-payment', 'pay_initial', { checkoutSession: checkoutId });
  f.payment('pay_initial', { checkoutId, subscriptionId: null, amountCents: 1890 });
  assert.equal((await notice()).status, 200, 'a different amount is discarded');
  f.payment('pay_initial', { checkoutId, subscriptionId: null, reference: 'another-order' });
  assert.equal((await notice()).status, 200, 'a different order reference is discarded');
  f.payment('pay_initial', { checkoutId, subscriptionId: null });
  assert.equal((await notice()).status, 503);
  assert.equal((await f.status()).body.plan.limit, 0);
  f.payment('pay_initial', { reference: 'another-order' });
  assert.equal((await notice()).status, 200);
  f.payment('pay_initial', { reference: f.checkout().externalReference });
  assert.equal((await notice()).status, 503);
  f.payment('pay_initial', { checkoutId });
  assert.equal((await notice()).status, 200);
  assert.equal((await f.status()).body.plan.limit, 2);
});

test('an expired paused-pilot cycle keeps a zero seat limit for its owner', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('initial', { checkoutId: checkout.id });
  assert.equal((await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout)).status, 200);
  f.boot({ cfg: null });
  assert.equal(f.org.trainerSeats(uid).limit, 2);
  f.setTime('2026-02-28T03:00:00Z');
  assert.equal(f.org.trainerSeats(uid).limit, 0);
  assert.equal(f.org.trainerSeats('u_other'), null);
});

test('a browser cannot activate seats or create duplicate simultaneous checkouts', async t => {
  const f = fixture(t);
  assert.equal((await f.start('u_other')).status, 404);
  assert.equal((await f.status(null)).status, 404);
  const pending = await Promise.all([f.start(), f.start()]);
  assert.deepEqual(pending.map(result => result.status).sort(), [201, 409]);
  assert.equal(f.createCalls.length, 1);
  assert.equal((await f.start()).status, 200);
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal(f.org.trainerSeats(uid).available, 0);
  assert.equal(f.org.trainerSeats('u_other'), null);
  assert.equal((await f.event('CHECKOUT_PAID', 'forged', 'checkout', f.checkout(), 'wrong')).status, 401);
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal((await f.event('CHECKOUT_PAID', 'check', 'checkout', f.checkout())).status, 503);
});

test('the checkout cancellation is private and retryable when the provider response is inconclusive', async t => {
  const f = fixture(t, plans, [uid, 'u_other']);
  const started = await f.start();
  const checkout = f.checkout();
  const orderId = checkout.externalReference;
  assert.equal(started.body.checkout.orderId, orderId);
  assert.equal(started.body.checkout.canCancel, true);
  assert.equal(f.ownsCheckout(uid), true);
  assert.equal(f.ownsCheckout(null), false);
  assert.equal(f.ownsCheckout('u_other'), false);
  assert.equal((await f.cancelCheckout(orderId, 'u_other')).status, 404);
  assert.equal((await f.cancelCheckout(orderId, null)).status, 404);
  assert.equal((await f.cancelCheckout(orderId, uid, { orderId, checkoutId: checkout.id })).status, 400);
  assert.deepEqual(f.checkoutCancelCalls, []);

  f.setCheckoutCancelWait(async () => null);
  assert.equal((await f.cancelCheckout(orderId)).status, 503);
  const pending = (await f.status()).body;
  assert.deepEqual(pending.checkout, { orderId, planId: 'starter', status: 'cancelling', canCancel: true });
  assert.equal(pending.canStartCheckout, false);
  assert.equal((await f.start()).status, 409);

  f.org.setFreeTrainer(uid, false);
  f.boot({ cfg: null });
  assert.equal(f.ownsCheckout(uid), true);
  const restricted = (await f.status()).body;
  assert.deepEqual(restricted.plans, []);
  assert.deepEqual(restricted.checkout, pending.checkout);
  assert.equal(restricted.canStartCheckout, false);
  f.setCheckoutCancelWait(async id => ({ id, status: 'CANCELED' }));
  const cancelled = await f.cancelCheckout(orderId);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.body.checkout, { orderId, planId: 'starter', status: 'cancelled', canCancel: false });
  assert.equal((await f.cancelCheckout(orderId)).status, 200);
  assert.equal((await f.status()).status, 404);
  assert.equal(f.ownsCheckout(uid), false);
  assert.deepEqual(f.checkoutCancelCalls, [checkout.id, checkout.id]);
  assert.deepEqual(f.cancelCalls, []);
});

test('a checkout that completed during cancellation never becomes an unpaid cancelled order', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  const orderId = checkout.externalReference;
  let release, notifyStarted;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notifyStarted = resolve; });
  f.setCheckoutCancelWait(() => { notifyStarted(); return hold; });
  const first = f.cancelCheckout(orderId);
  await started;
  const second = f.cancelCheckout(orderId);
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  assert.equal((await f.event('CHECKOUT_PAID', 'checkout-paid', 'checkout', { ...checkout, status: 'PAID' })).status, 200);
  release({ id: checkout.id, status: 'CANCELED' });
  assert.deepEqual((await Promise.all([first, second])).map(result => [result.status, result.body.code]),
    [[409, 'billing-checkout-completed'], [409, 'billing-checkout-completed']]);
  await f.event('CHECKOUT_CANCELED', 'late-checkout-cancel', 'checkout', { ...checkout, status: 'CANCELED' });
  const billed = (await f.status()).body;
  assert.equal(billed.checkout.status, 'paid');
  assert.equal(billed.checkout.canCancel, false);
  assert.equal(billed.renewal.status, 'active');
  assert.equal(billed.plan.limit, 2);
  assert.equal(f.ownsCheckout(uid), false);
  assert.deepEqual(f.checkoutCancelCalls, [checkout.id]);
  assert.deepEqual(f.cancelCalls, []);
});

test('a paid status from the cancellation response waits for payment proof and keeps renewal separate', async t => {
  const f = fixture(t);
  const { body } = await f.start();
  const checkout = f.checkout();
  f.setCheckoutCancelWait(async id => ({ id, status: 'PAID' }));
  assert.equal((await f.cancelCheckout(body.checkout.orderId)).body.code, 'billing-checkout-completed');
  const before = (await f.status()).body;
  assert.equal(before.checkout.status, 'reconciling');
  assert.equal(before.checkout.canCancel, false);
  assert.equal(before.renewal, null);
  assert.equal(before.plan.limit, 0);
  assert.equal(before.canStartCheckout, false);
  await f.event('CHECKOUT_CANCELED', 'late-cancel', 'checkout', { ...checkout, status: 'CANCELED' });
  assert.equal((await f.status()).body.checkout.status, 'reconciling');
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  f.boot({ cfg: null });
  const lookup = f.mock.lookupPayment;
  f.mock.lookupPayment = async id => ({ ...await lookup(id), checkoutId: 'another-checkout' });
  await f.retryPendingCheckouts();
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal((await f.status()).body.checkout.status, 'reconciling');
  f.mock.lookupPayment = lookup;
  await f.retryPendingCheckouts();
  assert.equal((await f.status()).body.renewal.status, 'active');
  assert.equal((await f.status()).body.plan.limit, 2);
  assert.deepEqual(f.cancelCalls, []);
});

test('only a matching authenticated checkout expiration releases an inconclusive cancellation', async t => {
  const f = fixture(t);
  const { body } = await f.start();
  const checkout = f.checkout();
  f.setCheckoutCancelWait(async () => ({ id: 'different_checkout', status: 'CANCELED' }));
  assert.equal((await f.cancelCheckout(body.checkout.orderId)).status, 503);
  await f.event('CHECKOUT_EXPIRED', 'unauthenticated-expiry', 'checkout', { ...checkout, status: 'EXPIRED' }, 'bad-token');
  await f.event('CHECKOUT_EXPIRED', 'other-reference', 'checkout', { ...checkout, status: 'EXPIRED', externalReference: 'other' });
  await f.event('CHECKOUT_EXPIRED', 'paid-snapshot', 'checkout', { ...checkout, status: 'PAID' });
  assert.equal((await f.status()).body.checkout.status, 'cancelling');

  await f.event('CHECKOUT_EXPIRED', 'expired', 'checkout', { ...checkout, status: 'EXPIRED' });
  assert.equal((await f.status()).body.checkout.status, 'expired');
  assert.equal((await f.status()).body.canStartCheckout, true);
  assert.equal((await f.cancelCheckout(body.checkout.orderId)).status, 200);
  assert.deepEqual(f.checkoutCancelCalls, [checkout.id]);
});

test('canonical checkout confirmation, duplicate notifications, month end and subsequent refund', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id, amountCents: 1 });
  assert.equal((await f.event('CHECKOUT_PAID', 'wrong-amount', 'checkout', checkout)).status, 200);
  assert.equal((await f.status()).body.plan.limit, 0);

  f.payment('pay_initial', { checkoutId: checkout.id });
  assert.equal((await f.event('CHECKOUT_PAID', 'ok', 'checkout', checkout)).status, 200);
  assert.equal((await f.event('CHECKOUT_PAID', 'ok', 'checkout', checkout)).status, 200);
  assert.equal((await f.pay('PAYMENT_RECEIVED', 'duplicate-payment', 'pay_initial')).status, 200);
  assert.equal((await f.status()).body.plan.expiresAt, when('2026-02-28T03:00:00Z'));
  assert.equal(f.org.trainerSeats(uid).available, 2);
  assert.equal((await f.start()).status, 409);

  f.payment('pay_next', { dueDate: '2026-02-28', status: 'RECEIVED' });
  await f.pay('PAYMENT_RECEIVED', 'renewal', 'pay_next');
  assert.equal((await f.status()).body.plan.expiresAt, when('2026-02-28T03:00:00Z'));
  f.setTime('2026-03-01T15:00:00Z');
  f.boot();
  assert.equal((await f.status()).body.plan.expiresAt, when('2026-03-31T03:00:00Z'));

  f.payment('pay_next', { dueDate: '2026-02-28', status: 'RECEIVED', refundedAmountCents: 100 });
  await f.pay('PAYMENT_PARTIALLY_REFUNDED', 'partial', 'pay_next');
  await f.pay('PAYMENT_CONFIRMED', 'late-paid', 'pay_next');
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal(f.org.trainerSeats(uid).available, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0].payments.length, 2);
});

test('a rescheduled renewal cannot overlap a recognized period and a moved cycle still lasts one month', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'first-paid', 'checkout', checkout);
  const current = (await f.status()).body.plan;
  assert.equal(current.expiresAt, when('2026-02-28T03:00:00Z'));

  f.setTime('2026-02-15T13:00:00Z');
  f.payment('overlapping', { originalDueDate: '2026-02-15', dueDate: '2026-02-15' });
  await f.pay('PAYMENT_CONFIRMED', 'overlapping-renewal-paid', 'overlapping');
  assert.deepEqual((await f.status()).body.plan, current);
  assert.equal((await f.status()).body.checkout.status, 'review');

  f.setTime('2026-03-15T13:00:00Z');
  f.payment('rescheduled', { originalDueDate: '2026-03-15', dueDate: '2026-03-20' });
  await f.pay('PAYMENT_CONFIRMED', 'rescheduled-renewal-paid', 'rescheduled');
  assert.deepEqual((await f.status()).body.plan, { limit: 2,
    startsAt: when('2026-03-15T03:00:00Z'), expiresAt: when('2026-04-15T03:00:00Z') });

  f.boot();
  f.payment('rescheduled', { originalDueDate: '2026-03-31', dueDate: '2026-03-31' });
  await f.pay('PAYMENT_RECEIVED', 'late-new-date', 'rescheduled');
  assert.equal((await f.status()).body.plan.expiresAt, when('2026-04-15T03:00:00Z'));
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(saved.orders[0].payments.map(row => row.id), ['pay_initial', 'rescheduled']);
});

async function activatePersonalWithInbox(t) {
  const f = fixture(t);
  const dir = path.dirname(f.file);
  const secret = 'personal-partial-payment-fixture';
  const webhookInbox = { file: path.join(dir, 'billing/asaas-inbox.enc'), secret, now: f.now };
  const pending = id => pendingAsaasEvents(dir, secret).find(row => row.event.id === id);
  f.boot({ webhookInbox });
  assert.equal((await f.start()).status, 201);
  const checkout = f.checkout();
  const first = f.payment('pay_initial', { checkoutId: checkout.id, reference: checkout.externalReference });
  f.subscription({ reference: first.reference });
  assert.equal((await f.event('CHECKOUT_PAID', 'initial-checkout', 'checkout', { ...checkout, status: 'PAID' })).status, 200);
  await eventually(() => f.seatPlan(uid).limit === 2);
  return { f, first, webhookInbox, pending };
}

test('an incomplete Personal renewal resumes after restart and lets the trainer accept and assign plans to a student', async t => {
  const { f, first, webhookInbox, pending } = await activatePersonalWithInbox(t);
  const student = 'u_student';
  const code = f.org.createCode({ ownerId: uid }).row;
  const connection = f.org.connect({ memberId: student, code, scopes: { plans: 'apply' } }).grant;
  const permissions = createPermissions({
    org: f.org, userById: id => ({ id }), isAdmin: () => false, flags: () => ({ trainers: true }),
  });
  const canAssign = () => permissions.can({ id: uid }, 'apply', { memberId: student }, 'plans').ok;

  f.setTime('2026-02-28T13:00:00Z');
  const renewal = f.payment('pay_renewal', { status: 'RECEIVED', dueDate: '2026-02-28', subscriptionId: null, reference: first.reference });
  const eventId = 'renewal-awaiting-subscription';
  const notify = () => f.pay('PAYMENT_RECEIVED', eventId, renewal.id, { externalReference: first.reference }, '2026-02-28 13:00:00');
  assert.equal((await notify()).status, 200);
  await eventually(() => pending(eventId)?.attempts > 0);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.throws(() => f.org.answer(uid, connection.id, true), { code: 'trainer-seats-expired' });
  assert.equal(canAssign(), false);

  f.payment(renewal.id, { ...renewal, subscriptionId: first.subscriptionId });
  f.setTime('2026-02-28T13:00:10Z');
  f.boot({ webhookInbox, cfg: null });
  await eventually(() => f.seatPlan(uid).limit === 2 && !pending(eventId));
  assert.equal((await notify()).status, 200);
  assert.equal(f.org.answer(uid, connection.id, true).status, 'active');
  assert.equal(canAssign(), true);
  assert.equal(f.org.trainerSeats(uid).available, 1);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-03-31T03:00:00Z'));
  assert.equal(f.createCalls.length, 1);
});

test('an incomplete receipt preserves paid Personal seats until the original amount can be checked', async t => {
  const { f, first, webhookInbox, pending } = await activatePersonalWithInbox(t);
  const start = f.seatPlan(uid);
  f.payment(first.id, { ...first, status: 'RECEIVED', amountCents: null });
  const eventId = 'receipt-awaiting-amount';
  const terms = { checkoutSession: first.checkoutId, externalReference: first.reference, billingType: card, value: first.amountCents / 100 };
  assert.equal((await f.pay('PAYMENT_RECEIVED', 'receipt-wrong-reference', first.id,
    { ...terms, externalReference: 'another-order' }, '2026-01-31 13:01:00')).status, 200);
  assert.equal((await f.pay('PAYMENT_RECEIVED', eventId, first.id, terms, '2026-01-31 13:02:00')).status, 200);
  await eventually(() => !pending('receipt-wrong-reference') && pending(eventId)?.attempts > 0);
  assert.deepEqual(f.seatPlan(uid), start);

  f.payment(first.id, { ...first, status: 'RECEIVED' });
  f.setTime('2026-01-31T13:03:00Z');
  f.boot({ webhookInbox });
  await eventually(() => !pending(eventId));
  assert.deepEqual(f.seatPlan(uid), start);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0].payments.map(row => row.id), [first.id]);
});

test('an incomplete refund suspends only the known Personal cycle until the link is confirmed after restart', async t => {
  const { f, first, webhookInbox, pending } = await activatePersonalWithInbox(t);
  const eventId = 'refund-awaiting-subscription';
  const terms = { checkoutSession: first.checkoutId, externalReference: first.reference, billingType: card, value: first.amountCents / 100 };
  const periods = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0].payments;
  const refund = (id, paymentId = first.id) => f.pay('PAYMENT_REFUNDED', id, paymentId, terms, '2026-01-31 13:01:00');
  const refunded = { ...first, status: 'REFUNDED', refundedAmountCents: first.amountCents };
  f.payment(first.id, { ...refunded, subscriptionId: 'wrong-subscription' });
  assert.equal((await refund('refund-wrong-subscription')).status, 200);
  await eventually(() => !pending('refund-wrong-subscription'));
  assert.equal(f.seatPlan(uid).limit, 2);

  f.payment(first.id, { ...refunded, subscriptionId: null });
  const unknown = f.payment('pay_unknown', { ...refunded, id: 'pay_unknown', subscriptionId: null });
  assert.equal((await refund('refund-unknown-payment', unknown.id)).status, 200);
  await eventually(() => !pending('refund-unknown-payment'));
  assert.equal(f.seatPlan(uid).limit, 2);

  assert.equal((await refund(eventId)).status, 200);
  await eventually(() => pending(eventId)?.attempts > 0);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal(periods()[0].status, 'suspended');

  f.payment(first.id, refunded);
  f.setTime('2026-01-31T13:10:00Z');
  f.boot({ webhookInbox });
  await eventually(() => !pending(eventId));
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.deepEqual(periods().map(row => [row.id, row.status]), [[first.id, 'refunded']]);
  assert.equal((await refund(eventId)).status, 200);
});

test('a pending refund suspends a legacy paid cycle until a later provider confirmation', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);

  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const legacyCycle = saved.orders[0].payments[0];
  delete legacyCycle.status;
  fs.writeFileSync(f.file, JSON.stringify(saved));
  f.boot();
  assert.equal(f.org.trainerSeats(uid).available, 2);

  f.payment('pay_initial', { checkoutId: checkout.id, refundPending: true });
  const refundRequested = () => f.pay('PAYMENT_REFUND_IN_PROGRESS', 'refund-pending', 'pay_initial', {}, '2026-01-31 13:04:00');
  assert.equal((await refundRequested()).status, 200);
  f.boot();
  assert.equal(f.org.trainerSeats(uid).available, 0);

  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.pay('PAYMENT_CONFIRMED', 'older-receipt', 'pay_initial', {}, '2026-01-31 13:00:00');
  assert.equal(f.org.trainerSeats(uid).available, 0);
  await f.pay('PAYMENT_REFUND_DENIED', 'refund-denied', 'pay_initial', {}, '2026-01-31 13:07:00');
  assert.equal(f.org.trainerSeats(uid).available, 2);
  assert.equal((await refundRequested()).status, 200);
  assert.equal(f.org.trainerSeats(uid).available, 2);
});

test('a final refund delivered ahead of the payment API persists a hold and retries after restart', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  assert.equal(f.org.trainerSeats(uid).available, 2);

  const finalRefund = () => f.pay('PAYMENT_REFUNDED', 'final-refund', 'pay_initial', { status: 'REFUNDED' }, '2026-01-31 13:04:00');
  const journal = () => JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal((await finalRefund()).status, 503);
  assert.equal(journal().events.includes('final-refund'), false);
  f.boot();
  assert.equal(f.org.trainerSeats(uid).available, 0);

  f.payment('pay_initial', { checkoutId: checkout.id, refundPending: true });
  assert.equal((await finalRefund()).status, 503);
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.pay('PAYMENT_RECEIVED', 'later-receipt', 'pay_initial', {}, '2026-01-31 13:06:00');
  assert.equal(f.org.trainerSeats(uid).available, 0);

  f.payment('pay_initial', { checkoutId: checkout.id, status: 'REFUNDED', refundedAmountCents: 990 });
  assert.equal((await finalRefund()).status, 200);
  assert.equal(journal().events.includes('final-refund'), true);
  assert.equal(journal().orders[0].payments[0].status, 'refunded');
  f.boot();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.pay('PAYMENT_RECEIVED', 'stale-provider-read', 'pay_initial', {}, '2026-01-31 13:09:00');
  assert.equal((await finalRefund()).status, 200);
  assert.equal(f.org.trainerSeats(uid).available, 0);
});

test('a provider response with unrecognized refund data cannot grant the first cycle', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id, refundsValid: false });
  assert.equal((await f.event('CHECKOUT_PAID', 'checkout-paid', 'checkout', checkout)).status, 503);
  const paymentConfirmed = () => f.pay('PAYMENT_CONFIRMED', 'payment-confirmed', 'pay_initial', { checkoutSession: checkout.id });
  assert.equal((await paymentConfirmed()).status, 503);
  assert.equal(f.org.trainerSeats(uid).available, 0);

  f.payment('pay_initial', { checkoutId: checkout.id, refundsValid: true });
  assert.equal((await paymentConfirmed()).status, 200);
  assert.equal(f.org.trainerSeats(uid).available, 2);
});

test('a known chargeback holds seats while the payment lookup is unavailable', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  assert.equal(f.org.trainerSeats(uid).available, 2);

  const lookup = f.mock.lookupPayment;
  f.mock.lookupPayment = async () => { throw new Error('temporary lookup failure'); };
  const dispute = () => f.pay('PAYMENT_CHARGEBACK_REQUESTED', 'chargeback', 'pay_initial', {}, '2026-01-31 13:04:00');
  assert.equal((await dispute()).status, 503);
  assert.equal(f.org.trainerSeats(uid).available, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).events.includes('chargeback'), false);

  f.mock.lookupPayment = lookup;
  f.payment('pay_initial', { checkoutId: checkout.id, status: 'CHARGEBACK_REQUESTED' });
  assert.equal((await dispute()).status, 200);
  assert.equal(f.org.trainerSeats(uid).available, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).events.includes('chargeback'), true);
});

test('the same chargeback receipt restores the original Personal cycle after the inbox restarts', async t => {
  const f = fixture(t);
  const dir = path.dirname(f.file);
  const secret = 'fixture-personal-restoration-inbox';
  const webhookInbox = { file: path.join(dir, 'billing/asaas-inbox.enc'), secret, now: f.now };
  const pending = id => pendingAsaasEvents(dir, secret).find(row => row.event.id === id);
  const periods = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0].payments;
  f.boot({ webhookInbox });
  await f.start();
  const checkout = f.checkout();
  const terms = { checkoutId: checkout.id, reference: checkout.externalReference };
  const payment = (status, extra) => f.payment('pay_same', { ...terms, status, paymentDate: '2026-01-31', ...extra });
  const send = (type, id, minute, links = {}) => f.pay(type, id, 'pay_same',
    { checkoutSession: terms.checkoutId, externalReference: terms.reference, ...links }, '2026-01-31 13:' + minute + ':00');
  f.subscription({ reference: terms.reference });
  payment('CONFIRMED');
  assert.equal((await send('PAYMENT_CONFIRMED', 'initial-receipt', '00')).status, 200);
  await eventually(() => f.seatPlan(uid).limit === 2);
  const original = f.seatPlan(uid);

  payment('AWAITING_CHARGEBACK_REVERSAL', { checkoutId: null, invalidLink: true });
  assert.equal((await send('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'hold', '03')).status, 200);
  await eventually(() => periods()[0].status === 'suspended');
  assert.equal((await send('PAYMENT_RECEIVED', 'older-receipt', '02')).status, 200);
  assert.equal((await send('PAYMENT_RECEIVED', 'divergent-receipt', '05', { checkoutSession: 'another_checkout' })).status, 200);
  await eventually(() => !pending('older-receipt') && !pending('divergent-receipt'));
  payment('RECEIVED', { checkoutId: null, invalidLink: true });
  assert.equal((await send('PAYMENT_RECEIVED', 'malformed-payment-detail', '05')).status, 200);
  await eventually(() => !pending('malformed-payment-detail'));
  const suspended = periods()[0];
  assert.equal(suspended.observedAt, '2026-01-31T13:03:00');

  const restored = () => send('PAYMENT_RECEIVED', 'restored-receipt', '04');
  payment('AWAITING_CHARGEBACK_REVERSAL');
  assert.equal((await restored()).status, 200);
  await eventually(() => pending('restored-receipt')?.attempts > 0);
  assert.deepEqual(periods(), [suspended]);
  assert.equal(f.seatPlan(uid).limit, 0);

  payment('RECEIVED');
  f.setTime('2026-01-31T13:10:00Z');
  f.boot({ webhookInbox });
  await eventually(() => f.seatPlan(uid).limit === 2 && !pending('restored-receipt'));
  assert.deepEqual(f.seatPlan(uid), original);
  assert.equal((await restored()).status, 200);
  assert.deepEqual(f.seatPlan(uid), original);
  assert.equal(periods().length, 1);

  payment('REFUNDED', { refundedAmountCents: plans[0].amountCents });
  assert.equal((await send('PAYMENT_REFUNDED', 'final-refund', '06')).status, 200);
  await eventually(() => periods()[0].status === 'refunded');
  payment('RECEIVED');
  assert.equal((await send('PAYMENT_RECEIVED', 'after-final-refund', '07')).status, 200);
  await eventually(() => !pending('after-final-refund'));
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal(periods()[0].status, 'refunded');
});

test('a suspended Personal cycle retries its newer receipt while the provider still omits the charge amount', async t => {
  const { f, first, webhookInbox, pending } = await activatePersonalWithInbox(t);
  const original = f.seatPlan(uid);
  const student = 'u_student';
  const code = f.org.createCode({ ownerId: uid }).row;
  const connection = f.org.connect({ memberId: student, code, scopes: { plans: 'apply' } }).grant;
  const periods = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders[0].payments;
  const terms = { checkoutSession: first.checkoutId, externalReference: first.reference, billingType: card, value: first.amountCents / 100 };
  const received = (id, minute, fields = terms) => f.pay('PAYMENT_RECEIVED', id, first.id, fields, `2026-01-31 13:${minute}:00`);
  const held = { ...first, status: 'AWAITING_CHARGEBACK_REVERSAL' };
  f.payment(first.id, held);
  assert.equal((await f.pay('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'held', first.id, terms, '2026-01-31 13:03:00')).status, 200);
  await eventually(() => periods()[0].status === 'suspended' && !pending('held'));
  const suspended = periods()[0];

  f.payment(first.id, { ...held, amountCents: null });
  const eventId = 'restoration-while-amount-missing';
  assert.equal((await received(eventId, '04')).status, 200);
  await eventually(() => !pending(eventId) || pending(eventId).attempts > 0);
  assert.ok(pending(eventId)?.attempts > 0);
  assert.equal((await received('different-amount', '05', { ...terms, value: 1 })).status, 200);
  await eventually(() => !pending('different-amount'));
  f.payment(first.id, { ...held, subscriptionId: null });
  assert.equal((await received('older-receipt-missing-link', '02')).status, 200);
  await eventually(() => !pending('older-receipt-missing-link'));
  assert.deepEqual(periods(), [suspended]);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.throws(() => f.org.answer(uid, connection.id, true), { code: 'trainer-seats-expired' });

  f.payment(first.id, { ...first, status: 'RECEIVED' });
  f.setTime('2026-01-31T13:10:00Z');
  f.boot({ webhookInbox, cfg: null });
  await eventually(() => !pending(eventId));
  assert.deepEqual(f.seatPlan(uid), original);
  assert.equal(f.org.answer(uid, connection.id, true).status, 'active');
  assert.equal(f.org.trainerSeats(uid).available, 1);
  assert.equal((await received(eventId, '04')).status, 200);
  assert.deepEqual(periods().map(row => [row.id, row.status]), [[first.id, 'paid']]);
  assert.equal(f.createCalls.length, 1);
});

test('a recorded cycle suspends if its own canonical charge has incompatible terms', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  assert.equal(f.org.trainerSeats(uid).available, 2);

  f.payment('pay_initial', { checkoutId: checkout.id, subscriptionId: 'sub_other', amountCents: 1 });
  await f.pay('PAYMENT_CONFIRMED', 'wrong-subscription', 'pay_initial');
  assert.equal(f.org.trainerSeats(uid).available, 2);

  for (const [label, terms] of [['amount', { amountCents: 1 }], ['method', { billingType: 'PIX' }]]) {
    f.payment('pay_initial', { checkoutId: checkout.id, ...terms });
    assert.equal((await f.pay('PAYMENT_CONFIRMED', 'wrong-' + label, 'pay_initial')).status, 200);
    f.boot();
    assert.equal(f.org.trainerSeats(uid).available, 0);

    f.payment('pay_initial', { checkoutId: checkout.id });
    await f.pay('PAYMENT_CONFIRMED', 'corrected-' + label, 'pay_initial');
    assert.equal(f.org.trainerSeats(uid).available, 2);
  }
});

test('an inactive renewal preserves paid seats and can be reactivated by the provider', async t => {
  const f = fixture(t);
  await f.start();
  f.subscription({ status: 'INACTIVE' });
  const checkout = f.checkout();
  await f.event('SUBSCRIPTION_INACTIVATED', 'too-early', 'subscription', { id: 'sub_test' });
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  const orderId = checkout.externalReference;
  assert.deepEqual((await f.status()).body.renewal, { orderId, status: 'inactive', canCancel: true });
  assert.equal(f.org.trainerSeats(uid).available, 2);
  f.setTime('2026-03-01T13:00:00Z');
  assert.equal((await f.status()).body.canStartCheckout, true);

  f.subscription();
  assert.equal((await f.event('SUBSCRIPTION_UPDATED', 'reactivated', 'subscription', { id: 'sub_test' })).status, 200);
  assert.deepEqual((await f.status()).body.renewal, { orderId, status: 'active', canCancel: true });
  assert.equal((await f.status()).body.canStartCheckout, false);

  f.subscription({ status: 'INACTIVE' });
  assert.equal((await f.event('SUBSCRIPTION_UPDATED', 'inactivated', 'subscription', { id: 'sub_test' })).status, 200);
  assert.deepEqual((await f.status()).body.renewal, { orderId, status: 'inactive', canCancel: true });
  assert.equal((await f.status()).body.canStartCheckout, true);
  assert.equal(f.ownsRenewal(uid), true);
});

async function reactivationFixture(t) {
  const f = fixture(t);
  assert.equal((await f.start()).status, 201);
  const checkout = f.checkout();
  const reference = checkout.externalReference;
  f.subscription({ reference });
  f.payment('pay_initial', { checkoutId: checkout.id, reference });
  await f.event('CHECKOUT_PAID', 'evt_initial_paid', 'checkout', checkout);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-02-28T03:00:00Z'));
  f.subscription({ reference, status: 'INACTIVE' });
  await f.event('SUBSCRIPTION_UPDATED', 'evt_inactive', 'subscription', { id: 'sub_test', externalReference: reference });
  f.setTime('2026-03-30T13:00:00Z');
  assert.equal(f.seatPlan(uid).limit, 0);
  const pay = (date, eventId = 'evt_' + date) => {
    const id = 'payment_' + date;
    f.payment(id, { dueDate: date, originalDueDate: date, paymentDate: date, reference });
    return f.pay('PAYMENT_CONFIRMED', eventId, id, { externalReference: reference }, date + ' 13:00:00');
  };
  return { f, reference, pay };
}

test('reactivation keeps the new verified day across shorter months and restarts', async t => {
  const { f, reference, pay } = await reactivationFixture(t);
  assert.equal((await pay('2026-03-30')).status, 503);
  assert.equal(f.seatPlan(uid).limit, 0);
  f.subscription({ reference, nextDueDate: '2026-03-30' });
  assert.equal((await pay('2026-03-30')).status, 200);
  assert.equal((await f.status()).body.renewal.status, 'active');
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-04-30T03:00:00Z'));

  const verificationCount = f.subscriptionLookups.length;
  for (const [date, next] of [['2026-04-30', '2026-05-30'], ['2026-05-30', '2026-06-30']]) {
    f.boot();
    f.setTime(date + 'T13:00:00Z');
    assert.equal((await pay(date)).status, 200);
    assert.equal(f.org.trainerSeats(uid).available, 2);
    assert.equal(f.seatPlan(uid).expiresAt, when(next + 'T03:00:00Z'));
  }
  assert.equal(f.subscriptionLookups.length, verificationCount);

  f.setTime('2026-06-29T13:00:00Z');
  assert.equal((await pay('2026-06-29')).status, 200);
  assert.equal((await f.status()).body.checkout.status, 'review');
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-06-30T03:00:00Z'));
  assert.equal((await f.cancel(reference)).status, 200);
  assert.equal(f.org.trainerSeats(uid).available, 2);
  f.boot();
  f.setTime('2026-06-30T13:00:00Z');
  assert.equal((await pay('2026-06-30')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 0);
  assert.equal((await f.status()).body.renewal.status, 'cancelled');
  assert.deepEqual(f.cancelCalls, ['sub_test']);
  assert.equal(f.createCalls.length, 1);
});

test('a new billing day requires a canonical subscription with the original Personal terms', async t => {
  const { f, reference, pay } = await reactivationFixture(t);
  for (const [field, value] of [['id', 'sub_other'], ['reference', 'another-order'], ['amountCents', 1990],
    ['cycle', 'YEARLY'], ['billingType', 'PIX'], ['deleted', true]]) {
    f.subscription({ reference, nextDueDate: '2026-03-30', [field]: value });
    await pay('2026-03-30', 'evt_mismatched_' + field);
    assert.equal(f.seatPlan(uid).limit, 0);
  }
  f.subscription({ reference, nextDueDate: '2026-03-30' });
  assert.equal((await pay('2026-03-30')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 2);
});

test('restoring a provisionally recorded moved payment still requires the verified subscription', async t => {
  const { f, reference, pay } = await reactivationFixture(t);
  f.payment('payment_2026-03-30', { reference, dueDate: '2026-03-30', status: 'CHARGEBACK_REQUESTED' });
  assert.equal((await f.pay('PAYMENT_CHARGEBACK_REQUESTED', 'evt_hold', 'payment_2026-03-30',
    { externalReference: reference }, '2026-03-30 12:00:00')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 0);
  f.boot();
  f.subscription({ reference, nextDueDate: '2026-03-30', cycle: 'YEARLY' });
  assert.equal((await pay('2026-03-30', 'evt_incompatible_restoration')).status, 200);
  assert.equal(f.seatPlan(uid).limit, 0);
  f.subscription({ reference, nextDueDate: '2026-03-30' });
  assert.equal((await pay('2026-03-30', 'evt_verified_restoration')).status, 200);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-04-30T03:00:00Z'));
});

test('the verified first Personal charge can retain a moved due date', async t => {
  const f = fixture(t);
  await f.start();
  f.setTime('2026-02-01T13:00:00Z');
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id, dueDate: '2026-02-01' });
  assert.equal((await f.event('CHECKOUT_PAID', 'evt_moved_first', 'checkout', checkout)).status, 200);
  assert.equal(f.seatPlan(uid).startsAt, when('2026-02-01T03:00:00Z'));
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-03-01T03:00:00Z'));
});

test('the short month uses the verified next day when the first moved receipt arrives out of order', async t => {
  const { f, reference, pay } = await reactivationFixture(t);
  f.subscription({ reference, nextDueDate: '2026-05-30' });
  f.setTime('2026-04-30T13:00:00Z');
  assert.equal((await pay('2026-04-30')).status, 200);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-05-30T03:00:00Z'));
  assert.equal((await pay('2026-03-30')).status, 200);
  f.boot();
  f.setTime('2026-05-30T13:00:00Z');
  assert.equal((await pay('2026-05-30')).status, 200);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-06-30T03:00:00Z'));
});

test('a legacy paid moved cycle supplies the next anchor without rewriting its dates', async t => {
  const { f, reference, pay } = await reactivationFixture(t);
  f.subscription({ reference, nextDueDate: '2026-03-30' });
  assert.equal((await pay('2026-03-30')).status, 200);
  const legacy = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const moved = legacy.orders[0].payments.find(payment => payment.id === 'payment_2026-03-30');
  delete moved.anchorDay;
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  const verificationCount = f.subscriptionLookups.length;
  f.boot();
  f.setTime('2026-04-30T13:00:00Z');
  assert.equal((await pay('2026-04-30')).status, 200);
  assert.equal(f.seatPlan(uid).expiresAt, when('2026-05-30T03:00:00Z'));
  assert.equal(f.subscriptionLookups.length, verificationCount);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(saved.orders[0].payments.find(payment => payment.id === moved.id), moved);
});

test('only the owner can stop renewal, concurrent attempts coalesce, and the paid period remains', async t => {
  const f = fixture(t, plans, [uid, 'u_other']);
  await f.start();
  const checkout = f.checkout();
  const orderId = checkout.externalReference;
  assert.equal((await f.cancel(orderId)).status, 404);
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);

  const before = (await f.status()).body;
  assert.deepEqual(before.renewal, { orderId, status: 'active', canCancel: true });
  assert.equal(f.ownsRenewal(uid), true);
  assert.equal(f.ownsRenewal('u_other'), false);
  assert.equal((await f.status('u_other')).body.renewal, null);
  assert.equal((await f.cancel(orderId, 'u_other')).status, 404);
  assert.equal((await f.cancel(orderId, null)).status, 404);
  assert.equal((await f.cancel(orderId, uid, { orderId, subscriptionId: 'sub_test' })).status, 400);
  assert.deepEqual(f.cancelCalls, []);

  let release, notifyStarted;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notifyStarted = resolve; });
  f.setCancelWait(() => { notifyStarted(); return hold; });
  const first = f.cancel(orderId);
  await started;
  const second = f.cancel(orderId);
  const pending = (await f.status()).body;
  assert.deepEqual(pending.renewal, { orderId, status: 'cancelling', canCancel: true });
  assert.equal(pending.canStartCheckout, false);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.status, b.status, (await f.cancel(orderId)).status], [200, 200, 200]);
  assert.deepEqual(f.cancelCalls, ['sub_test']);
  assert.deepEqual(a.body.renewal, { orderId, status: 'cancelled', canCancel: false });
  assert.deepEqual(a.body.plan, before.plan);
  assert.equal(f.ownsRenewal(uid), false);
  assert.equal(f.org.trainerSeats(uid).available, 2);
  assert.equal((await f.start()).status, 409);

  f.payment('pay_after_cancel', { dueDate: '2026-02-28', paymentDate: '2026-02-28' });
  await f.pay('PAYMENT_RECEIVED', 'late-renewal', 'pay_after_cancel');
  f.setTime('2026-02-28T15:00:00Z');
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal((await f.status()).body.canStartCheckout, true);
  assert.equal((await f.start()).status, 201);
  assert.equal((await f.cancel(orderId)).status, 200);
  assert.deepEqual(f.cancelCalls, ['sub_test']);
});

test('the owner can retry an interrupted cancellation with the catalog off and the role revoked', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  const orderId = checkout.externalReference;
  f.setCancelWait(() => { throw new Error('temporary Asaas failure'); });
  assert.equal((await f.cancel(orderId)).status, 503);

  f.org.setFreeTrainer(uid, false);
  f.boot({ cfg: null });
  assert.equal(f.ownsRenewal(uid), true);
  assert.equal((await f.status('u_other')).status, 404);
  const status = await f.status();
  assert.deepEqual(status.body, { mode: 'sandbox', providerAvailable: true, plans: [], canStartCheckout: false,
    plan: { limit: 0, startsAt: 0, expiresAt: 0 }, checkout: null,
    renewal: { orderId, status: 'cancelling', canCancel: true } });
  f.setCancelWait(null);
  const cancelled = await f.cancel(orderId);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.renewal.status, 'cancelled');
  assert.equal(f.ownsRenewal(uid), false);
  assert.deepEqual(f.cancelCalls, ['sub_test', 'sub_test']);

  f.boot();
  f.org.setFreeTrainer(uid, true);
  assert.equal((await f.status()).body.plan.limit, 2);
});

test('a deletion notice waits for Asaas and cannot be undone by a stale active response', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  f.setCancelWait(() => { throw new Error('DELETE timed out'); });
  assert.equal((await f.cancel(checkout.externalReference)).status, 503);
  const deletion = () => f.event('SUBSCRIPTION_DELETED', 'deleted', 'subscription', { id: 'sub_test' });
  assert.equal((await deletion()).status, 503);
  assert.equal((await f.status()).body.renewal.status, 'cancelling');

  f.subscription({ status: 'INACTIVE' });
  assert.equal((await f.event('SUBSCRIPTION_UPDATED', 'inactive', 'subscription', { id: 'sub_test' })).status, 200);
  assert.equal((await deletion()).status, 503);
  assert.equal((await f.status()).body.renewal.status, 'cancelling');
  assert.equal((await f.status()).body.plan.limit, 2);

  f.setTime('2026-02-28T15:00:00Z');
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal((await f.status()).body.canStartCheckout, false);
  assert.equal((await f.start()).status, 409);

  f.subscription({ status: 'EXPIRED' });
  assert.equal((await f.event('SUBSCRIPTION_UPDATED', 'expired', 'subscription', { id: 'sub_test' })).status, 200);
  assert.equal((await deletion()).status, 503);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).events.includes('deleted'), false);
  assert.equal((await f.status()).body.renewal.status, 'cancelling');
  assert.equal((await f.status()).body.canStartCheckout, false);

  const lookup = f.mock.lookupSubscription;
  f.mock.lookupSubscription = async () => null;
  assert.equal((await deletion()).status, 200);
  f.mock.lookupSubscription = lookup;
  f.boot();
  f.subscription();
  assert.equal((await f.event('SUBSCRIPTION_UPDATED', 'old-active', 'subscription', { id: 'sub_test' })).status, 200);
  assert.equal((await f.status()).body.renewal.status, 'cancelled');
  assert.equal((await f.status()).body.canStartCheckout, true);
  assert.deepEqual(f.cancelCalls, ['sub_test']);
});

test('account removal keeps only the verified subscription reference until cancellation completes', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  f.setCancelWait(() => hold);
  f.removeUser(uid);
  const savedOrders = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders;
  assert.deepEqual(savedOrders(), [{ id: checkout.externalReference, subscriptionId: 'sub_test',
    cancelRequested: true, payments: [] }]);
  assert.equal(f.ownsRenewal(uid), false);
  assert.equal(f.seatPlan(uid).limit, 0);
  f.subscription({ deleted: true });
  assert.equal((await f.event('SUBSCRIPTION_DELETED', 'removed', 'subscription', { id: 'sub_test' })).status, 200);
  assert.deepEqual(savedOrders(), []);
  release();
});

test('account removal during checkout creation cancels the returned checkout without preserving its URL', async t => {
  const f = fixture(t);
  let release, notifyStarted;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notifyStarted = resolve; });
  f.setCreateWait(() => { notifyStarted(); return hold; });
  const creation = f.start();
  await started;
  const checkout = f.checkout();
  f.org.setFreeTrainer(uid, false);
  f.removeUser(uid);
  const orders = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).orders;
  assert.deepEqual(orders(), [{ id: checkout.externalReference, amountCents: 990, status: 'creating',
    payments: [], checkoutCancelRequested: true }]);
  assert.equal(f.ownsCheckout(uid), false);
  release();
  assert.equal((await creation).status, 404);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.checkoutCancelCalls, [checkout.id]);
  assert.deepEqual(orders(), []);
  assert.deepEqual(f.cancelCalls, []);
});

test('an attributable late payment after account removal stops only a verified recurrence', async t => {
  const f = fixture(t);
  f.setCreateWait(() => { throw new Error('lost checkout response'); });
  assert.equal((await f.start()).status, 503);
  const checkout = f.checkout();
  f.removeUser(uid);
  f.boot();
  const notice = () => f.event('CHECKOUT_PAID', 'after-removal', 'checkout', { ...checkout, status: 'PAID' });
  assert.equal((await notice()).status, 503);
  f.payment('pay_initial', { checkoutId: checkout.id, reference: 'a-different-order' });
  f.subscription();
  assert.equal((await notice()).status, 200);
  assert.deepEqual(f.cancelCalls, []);

  f.payment('pay_initial', { checkoutId: checkout.id, status: 'PENDING' });
  f.subscription({ reference: 'a-different-order' });
  assert.equal((await notice()).status, 200);
  assert.deepEqual(f.cancelCalls, []);
  f.subscription();
  f.setCancelWait(() => { throw new Error('subscription removal temporarily unavailable'); });
  assert.equal((await f.pay('PAYMENT_CREATED', 'created-payment', 'pay_initial', { checkoutSession: checkout.id })).status, 503);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).orders, [
    { id: checkout.externalReference, subscriptionId: 'sub_test', cancelRequested: true, payments: [] },
  ]);
  assert.equal(f.seatPlan(uid).limit, 0);
  f.boot();
  f.setCancelWait(null);
  assert.equal((await notice()).status, 200);
  assert.equal((await notice()).status, 200);
  assert.deepEqual(f.cancelCalls, ['sub_test', 'sub_test']);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).orders, []);
  assert.equal(f.seatPlan(uid).limit, 0);
});

test('a paid package holds a stopped student’s seat during the cycle while revoking the grant', async t => {
  const f = fixture(t);
  const { org } = f;
  await f.start();
  f.subscription();
  const checkout = f.checkout();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  const code = { ownerId: uid, kind: 'trainer', uses: 0 };
  const request = memberId => org.connect({ memberId, code, scopes: { workouts: 'view' }, lang: 'pt-BR' }).grant;
  const first = request('u_a');
  org.answer(uid, first.id, true);
  org.answer(uid, request('u_b').id, true);
  org.endGrant(first.id, 'member');
  assert.equal(org.trainerSeats(uid).held, 1);
  assert.throws(() => org.answer(uid, request('u_c').id, true), { code: 'trainer-seats-full' });
  assert.equal(org.answer(uid, request('u_a').id, true).status, 'active');
});

test('local timeout cannot start a second checkout, and a late refund binds without activating seats', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.setTime('2026-01-31T14:00:00Z');
  assert.equal((await f.status()).body.checkout.status, 'reconciling');
  assert.equal((await f.start()).status, 409);
  assert.equal(f.createCalls.length, 1);

  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id, status: 'REFUNDED', refundedAmountCents: 990 });
  assert.equal((await f.event('CHECKOUT_PAID', 'late', 'checkout', checkout)).status, 200);
  assert.equal((await f.status()).body.plan.limit, 0);
  assert.equal((await f.status()).body.canStartCheckout, false);
});

test('a suspended trainer’s refund is reconciled before the trainer can return', async t => {
  const f = fixture(t);
  await f.start();
  const checkout = f.checkout();
  f.subscription();
  f.payment('pay_initial', { checkoutId: checkout.id });
  await f.event('CHECKOUT_PAID', 'paid', 'checkout', checkout);
  f.org.setFreeTrainer(uid, false);
  const restricted = await f.status();
  assert.equal(restricted.status, 200);
  assert.equal(restricted.body.canStartCheckout, false);
  assert.deepEqual(restricted.body.plans, []);
  assert.equal(restricted.body.plan.limit, 0);
  assert.equal(restricted.body.renewal.canCancel, true);
  f.payment('pay_initial', { checkoutId: checkout.id, status: 'REFUNDED' });
  assert.equal((await f.pay('PAYMENT_REFUNDED', 'refunded', 'pay_initial')).status, 200);
  f.org.setFreeTrainer(uid, true);
  assert.equal((await f.status()).body.plan.limit, 0);
});
