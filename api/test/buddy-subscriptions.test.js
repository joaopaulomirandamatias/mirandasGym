import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAsaasSandbox, normalizeAsaasWebhook } from '../billing/asaas.js';
import { createAsaasInbox } from '../billing/asaas-inbox.js';
import { buddySubscriptionConfig, buddySubscriptionRecoveryConfig } from '../billing/buddy-subscriptions-config.js';
import { createBuddySubscriptions } from '../billing/buddy-subscriptions-routes.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';
import { eventually } from './helpers.mjs';

const base = '/api/billing/buddy/subscriptions';
const friends = '/api/admin/buddy/friends';
const DAY = 86400000;
const firstDay = '2026-01-31';
const catalog = [
  { id: 'individual-test', kind: 'individual', label: 'Individual teste', credits: 3, amountCents: 1400 },
  { id: 'group-test', kind: 'group', label: 'Grupo teste', credits: 5, amountCents: 3900 }
];
const sandbox = {
  ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'test-key-not-a-credential',
  ASAAS_SANDBOX_WEBHOOK_TOKEN: 'mock-token-with-sufficient-length', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'ana,caio',
  ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(catalog),
};
const iso = date => Date.parse(date + 'T12:00:00Z');

function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-subscription-test-'));
  const file = path.join(dir, 'subscriptions.json');
  let time = iso(firstDay);
  const now = () => time;
  const cfg = buddySubscriptionConfig({
    ...sandbox, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(overrides.catalog || catalog),
  }, 'https://budboost.test');
  const users = new Map(['ana', 'caio', 'dora', 'admin'].map(id => [id, { id, name: id }]));
  const readSession = req => users.get(req.uid);
  const json = (res, status, body) => Object.assign(res, { status, body });
  const readBody = async req => req.body || {};
  const variants = new Map();
  const payments = new Map();
  const created = [];
  const cancelled = [];
  const cancelledCheckouts = [];
  let subs;
  const provider = {
    async createCheckout(input) {
      const id = `cks_${created.length + 1}`;
      created.push({ ...input, id });
      if (overrides.createCheckout) await overrides.createCheckout();
      return { id, url: `https://sandbox.asaas.com/checkoutSession/show?id=${id}` };
    },
    lookupSubscription: async id => variants.get(id),
    lookupPayment: async id => payments.get(id),
    async listCheckoutPayments(id) {
      const linked = [...payments.values()].filter(item => item.checkoutId === id);
      return overrides.paymentSummary ? linked.map(overrides.paymentSummary) : linked;
    },
    async cancelCheckout(id) {
      cancelledCheckouts.push(id);
      return overrides.cancelCheckout ? overrides.cancelCheckout(id) : { id, status: 'CANCELED' };
    },
    async cancelSubscription(id) {
      cancelled.push(id);
      if (overrides.cancelSubscription) await overrides.cancelSubscription();
      variants.delete(id);
    },
    ...overrides.provider
  };
  const buddy = createBuddyRoutes({ dir: path.join(dir, 'buddy'), secret: 'buddy-test-long-secret', json, readBody, readSession,
    requireAdmin(req, res) {
      if (req.uid === 'admin') return readSession(req);
      json(res, 403, { error: 'forbidden' });
    }, userById: uid => users.get(uid), enabled: true, now,
    paidIndividualCycle: uid => subs.cycle(uid, 'individual'), paidGroupCycle: (uid, groupId) => subs.cycle(uid, 'group', groupId),
    paidGroupLocked: (uid, groupId) => subs.groupLocked(uid, groupId),
    answer: overrides.answer || (async () => ({ ok: true, answer: 'Resposta de teste.', sources: [] }))
  });
  function initialize(accounts = cfg.accounts, nextCatalog = cfg.catalog) {
    subs?.stop();
    subs = createBuddySubscriptions({ cfg: { ...cfg, accounts, catalog: nextCatalog }, file,
      json, readBody, readSession, provider, now, canCheckout: overrides.canCheckout,
      groupTarget: overrides.groupTarget || buddy.groupSubscriptionTarget, ownsGroup: overrides.ownsGroup || buddy.ownsGroupSubscription });
  }
  initialize();
  t.after(() => { subs.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  async function call(route, uid = 'ana', body, url = route.split(' ')[1]) {
    const res = {};
    await (subs.routes[route] || buddy.routes[route])({ uid, body, url }, res);
    return res;
  }
  const get = (uid = 'ana') => call('GET ' + base, uid).then(res => res.body);
  const start = (planId = catalog[0].id, uid = 'ana', extra) => call('POST ' + base, uid, { planId, ...extra });
  const cancel = (kind, revision, uid = 'ana', action) => call('POST ' + base + '/cancel', uid, { kind, revision, action });
  const consent = (uid = 'ana') => call('POST /api/buddy/consent', uid, { accepted: true, version: 1 });
  const account = (uid = 'ana') => call('GET /api/buddy', uid).then(res => res.body);
  const chat = (uid = 'ana', params) => call('POST /api/buddy/chat', uid, {
    requestId: `${now()}-${randomUUID()}`, question: 'Como começo a caminhar?', ...params
  });
  const setGroup = (body = {}) => call('PUT ' + friends, 'admin', { ownerId: 'ana', action: 'start', revision: null,
    limit: 1, expiresAt: now() + DAY, memberIds: ['ana', 'caio'], ...body });
  function canonical({ checkout = created[0], id = `pay_${payments.size + 1}`, subId = `sub_${checkout.id}`,
    date = firstDay, first = true, ...overrides } = {}) {
    const pay = { id, subscriptionId: subId, checkoutId: first ? checkout.id : null, dueDate: date, originalDueDate: date,
      status: 'CONFIRMED', reference: checkout.reference, amountCents: checkout.amountCents, billingType: 'CREDIT_CARD',
      refundedAmountCents: 0, refundsValid: true, paymentDate: date, ...overrides };
    if (!variants.has(subId)) variants.set(subId, { id: subId, amountCents: checkout.amountCents,
      billingType: 'CREDIT_CARD', cycle: 'MONTHLY', status: 'ACTIVE', reference: checkout.reference });
    payments.set(id, pay);
    return pay;
  }
  let nextEvent = 0;
  function checkoutHook(type = 'CHECKOUT_PAID', checkout = created[0], key = `evt_${++nextEvent}`) {
    return subs.handleWebhook({ id: key, type, checkout: {
      id: checkout.id, reference: checkout.reference, status: checkout.status, chargeTypes: checkout.chargeTypes || ['RECURRENT'],
    } });
  }
  function paymentHook(type, payment, at = '2026-01-31T12:00:00', key = `evt_${++nextEvent}`) {
    return subs.handleWebhook({ id: key, type, at, payment });
  }
  function subscriptionHook(subscription) {
    return subs.handleWebhook({ id: `evt_${++nextEvent}`, type: 'SUBSCRIPTION_UPDATED', subscription });
  }
  const openInbox = () => createAsaasInbox({ file: path.join(dir, 'inbox.enc'), secret: 'subscription-inbox-test-fixture',
    now, process: notice => subs.handleWebhook(notice) });
  return { call, get, start, cancel, consent, account, chat, setGroup, created, cancelled, cancelledCheckouts, payments, variants,
    canonical, checkoutHook, paymentHook, subscriptionHook, openInbox, initialize, buddy, now, users, advanceTo: date => { time = iso(date); },
    cycle: (...args) => subs.cycle(...args), appAccess: uid => subs.appAccess(uid),
    advance: ms => { time += ms; }, removeUser: uid => subs.removeUser(uid),
    seedPaidPaymentWithoutAnchor(id) {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const payment = state.orders.flatMap(order => order.payments).find(payment => payment.id === id);
      assert.equal(payment.status, 'paid');
      delete payment.anchorDay;
      fs.writeFileSync(file, JSON.stringify(state));
      initialize();
    },
    seedLegacyCheckoutReview(paymentId) {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const [order] = state.orders;
      order.reviewPaymentId = paymentId;
      delete order.checkoutPaymentPending;
      delete order.checkoutPaymentAmbiguous;
      fs.writeFileSync(file, JSON.stringify(state));
      initialize();
    },
    retryCancellations: () => subs.retryCancellations() };
}

function paidCheckoutNotice(checkout, id) {
  return { id, type: 'CHECKOUT_PAID', checkout: { id: checkout.id, reference: checkout.reference, status: 'PAID', chargeTypes: ['RECURRENT'] } };
}

test('chooses the compatible checkout charge regardless of the order of divergent rows', async t => {
  for (const reverse of [false, true]) await t.test(reverse ? 'valid charge first' : 'divergent charge first', async t => {
    const s = setup(t);
    await s.start();
    const wrongAmount = () => s.canonical({ id: 'pay_wrong_amount', amountCents: 1 });
    const wrongSubscription = () => {
      const payment = s.canonical({ id: 'pay_wrong_subscription', subId: 'sub_wrong' });
      s.variants.set(payment.subscriptionId, { ...s.variants.get(payment.subscriptionId), amountCents: 900 });
    };
    const correct = () => s.canonical({ id: 'pay_correct', subId: 'sub_correct' });
    for (const charge of reverse ? [correct, wrongSubscription, wrongAmount] : [wrongAmount, wrongSubscription, correct]) charge();
    assert.equal(await s.checkoutHook(), true);
    assert.equal((await s.get()).subscriptions.individual.status, 'active');
    assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
    const { revision } = (await s.get()).subscriptions.individual;
    assert.equal((await s.cancel('individual', revision)).status, 200);
    assert.deepEqual(s.cancelled, ['sub_correct']);
  });
});

test('keeps competing eligible charges in review without binding or cancelling either subscription', async t => {
  const s = setup(t, { paymentSummary: payment => payment.id === 'pay_other'
    ? { ...payment, amountCents: 100, billingType: 'PIX', status: 'PENDING' } : payment });
  await s.start();
  s.canonical({ id: 'pay_first', subId: 'sub_first' });
  const other = s.canonical({ id: 'pay_other', subId: 'sub_other' });
  const notice = paidCheckoutNotice(s.created[0], 'evt_ambiguous');
  let inbox = s.openInbox();
  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.cycle('ana', 'individual'), null);
  s.initialize();
  await s.retryCancellations();
  inbox = s.openInbox();
  assert.equal(inbox.accept(notice), false);
  await assert.rejects(s.paymentHook('PAYMENT_RECEIVED', other), /requires verification/);
  const { status, revision, canCancel } = (await s.get()).subscriptions.individual;
  assert.equal(status, 'review');
  assert.equal(canCancel, false);
  assert.equal((await s.cancel('individual', revision)).status, 409);
  assert.equal(s.cycle('ana', 'individual'), null);
  assert.deepEqual(s.cancelled, []);
  assert.deepEqual(s.cancelledCheckouts, []);
});

test('an early receipt or overdue notice cannot choose between eligible or inconclusive charges', async t => {
  for (const event of ['PAYMENT_RECEIVED', 'PAYMENT_OVERDUE']) await t.test(event, async t => {
    const s = setup(t);
    await s.start();
    const paid = s.canonical({ id: 'pay_direct', subId: 'sub_direct', status: event === 'PAYMENT_OVERDUE' ? 'OVERDUE' : 'RECEIVED' });
    const other = s.canonical({ id: 'pay_other', subId: 'sub_other' });
    const send = () => s.paymentHook(event, paid, '2026-01-31T12:05:00', 'evt_a3_direct_before_checkout');
    s.payments.set(other.id, { ...other, subscriptionId: null });
    await assert.rejects(send(), /requires verification/);
    assert.equal((await s.get()).subscriptions.individual.status, 'review');
    s.payments.set(other.id, other);
    s.initialize();
    await assert.rejects(send(), /requires verification/);
    const { status, canCancel, revision } = (await s.get()).subscriptions.individual;
    assert.equal(status, 'review');
    assert.equal(canCancel, false);
    assert.equal(s.cycle('ana', 'individual'), null);
    assert.equal((await s.cancel('individual', revision)).status, 409);
    assert.deepEqual(s.cancelled, []);

    s.payments.set(other.id, { ...other, amountCents: 2200 });
    assert.equal(await send(), true);
    if (event === 'PAYMENT_OVERDUE') {
      assert.equal((await s.get()).subscriptions.individual.canCancel, true);
      assert.equal(s.cycle('ana', 'individual'), null);
      s.payments.set(paid.id, { ...paid, status: 'RECEIVED' });
      await s.paymentHook('PAYMENT_RECEIVED', paid, '2026-01-31T12:10:00');
    }
    assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
    const active = (await s.get()).subscriptions.individual;
    assert.equal((await s.cancel('individual', active.revision)).status, 200);
    assert.deepEqual(s.cancelled, ['sub_direct']);
  });
});

test('reuses a direct payment detail omitted by a successful checkout listing but waits on a listing failure', async t => {
  let listAvailable = false;
  let detailReads = 0;
  const s = setup(t, { provider: {
    async listCheckoutPayments(checkoutId) {
      assert.equal(checkoutId, s.created[0].id);
      if (!listAvailable) throw new Error('checkout list unavailable');
      return [];
    },
    async lookupPayment(id) { detailReads++; return s.payments.get(id); },
  } });
  await s.start();
  const paid = s.canonical();
  const send = () => s.paymentHook('PAYMENT_RECEIVED', paid, '2026-01-31T12:05:00', 'evt_a3_direct_list_delayed');
  await assert.rejects(send(), /checkout list unavailable/);
  assert.equal(s.cycle('ana', 'individual'), null);
  assert.equal((await s.get()).subscriptions.individual.canCancel, false);
  assert.equal(detailReads, 1);

  listAvailable = true;
  assert.equal(await send(), true);
  assert.equal(detailReads, 2);
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
});

test('preserves an incomplete candidate across restart until the same checkout can be verified', async t => {
  const s = setup(t);
  await s.start();
  const paid = s.canonical();
  const incomplete = s.canonical({ id: 'pay_incomplete', subId: 'sub_partial', amountCents: null });
  const notice = paidCheckoutNotice(s.created[0], 'evt_incomplete_candidate');
  let inbox = s.openInbox();
  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.cycle('ana', 'individual'), null);
  s.initialize();
  await assert.rejects(s.paymentHook('PAYMENT_RECEIVED', paid), /requires verification/);
  s.payments.set(incomplete.id, { ...incomplete, amountCents: 2200 });
  s.advance(5_000);
  inbox = s.openInbox();
  assert.equal(await inbox.run(), 1);
  assert.equal(inbox.accept(notice), false);
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
});

test('recovers a legacy first-payment review once the original terms are proved without replaying the inbox', async t => {
  const s = setup(t);
  await s.start();
  const legacy = s.canonical({ id: 'pay_legacy', subId: 'sub_legacy' });
  s.canonical({ id: 'pay_correct', subId: 'sub_correct' });
  const notice = paidCheckoutNotice(s.created[0], 'evt_retained_legacy_checkout');
  let inbox = s.openInbox();
  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  s.seedLegacyCheckoutReview(legacy.id);
  s.payments.set(legacy.id, { ...legacy, amountCents: 2300 });
  inbox = s.openInbox();
  assert.equal(await inbox.run(), 0);
  assert.equal(inbox.accept(notice), false);
  await s.retryCancellations();
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
  assert.deepEqual(s.cancelled, []);
  assert.equal(s.created.length, 1);
});

test('an installment in the canonical charge cannot bind an early receipt to a monthly checkout', async t => {
  const raw = new Map();
  const adapter = createAsaasSandbox({ apiKey: sandbox.ASAAS_SANDBOX_API_KEY, webhookToken: sandbox.ASAAS_SANDBOX_WEBHOOK_TOKEN,
    async fetchImpl(url) {
      const pathname = new URL(url).pathname;
      assert.match(pathname, /^\/v3\/payments\/pay_[a-z_]+$/);
      return Response.json(raw.get(pathname.split('/').at(-1)));
    } });
  const s = setup(t, { provider: { lookupPayment: adapter.lookupPayment } });
  await s.start();
  const checkout = s.created[0];
  const providerCharge = (payment, terms) => ({ id: payment.id, status: 'RECEIVED', value: 14, billingType: 'CREDIT_CARD',
    paymentDate: firstDay, originalDueDate: firstDay, dueDate: firstDay, subscription: payment.subscriptionId,
    checkoutSession: checkout.id, externalReference: checkout.reference, ...terms });
  const installment = s.canonical({ id: 'pay_installment', subId: 'sub_installment', installmentLinked: true });
  raw.set(installment.id, providerCharge(installment, { installment: 'ins_early' }));
  assert.equal(await s.paymentHook('PAYMENT_RECEIVED', { ...installment, installmentLinked: undefined }), true);
  assert.equal((await s.get()).subscriptions.individual.status, 'ready');
  assert.equal(s.cycle('ana', 'individual'), null);
  const paid = s.canonical({ id: 'pay_recurring', subId: 'sub_recurring' });
  raw.set(paid.id, providerCharge(paid));
  assert.equal(await s.checkoutHook(), true);
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 3);
  assert.deepEqual(s.cancelled, []);
});

test('only the checkout owner can cancel and concurrent requests close the same checkout once', async t => {
  const s = setup(t);
  const { subscriptions } = (await s.start()).body;
  const ready = subscriptions.individual;
  assert.equal(ready.canCancelCheckout, true);
  assert.equal(ready.canCancel, false);
  assert.equal((await s.cancel('individual', ready.revision, 'caio', 'checkout')).status, 409);
  assert.equal((await s.cancel('individual', ready.revision)).status, 409);
  const attempt = () => s.cancel('individual', ready.revision, 'ana', 'checkout');
  const results = await Promise.all([attempt(), attempt()]);
  for (const { status, body } of results) {
    assert.equal(status, 200);
    assert.equal(body.subscriptions.individual.status, 'checkout-cancelled');
    assert.equal(body.subscriptions.individual.checkoutUrl, undefined);
  }
  assert.deepEqual(s.cancelledCheckouts, [s.created[0].id]);
  assert.equal((await s.start()).status, 201);
  assert.equal((await attempt()).status, 409);
  assert.deepEqual(s.cancelledCheckouts, [s.created[0].id]);
});

test('an unconfirmed checkout cancellation stays pending until an authorized retry verifies it', async t => {
  let confirmed = false;
  const s = setup(t, { cancelCheckout: id => confirmed ? { id, status: 'EXPIRED' } : null });
  const ready = (await s.start()).body.subscriptions.individual;
  const attempt = () => s.cancel('individual', ready.revision, 'ana', 'checkout');
  assert.equal((await attempt()).status, 503);
  s.initialize();
  const pending = (await s.get()).subscriptions.individual;
  assert.equal(pending.status, 'reconciling');
  assert.equal(pending.checkoutUrl, undefined);
  assert.equal((await s.start()).status, 409);
  confirmed = true;
  assert.equal((await attempt()).body.subscriptions.individual.status, 'expired');
  assert.equal((await s.start()).status, 201);
});

test('removing an account from the pilot hides its existing payment link and preserves checkout cancellation', async t => {
  const s = setup(t);
  const { subscriptions } = (await s.start()).body;
  assert.ok(subscriptions.individual.checkoutUrl);
  s.initialize(new Set(['caio']));
  const retained = await s.get();
  assert.deepEqual(retained.plans, []);
  assert.equal(retained.subscriptions.individual.checkoutUrl, undefined);
  assert.equal(retained.subscriptions.individual.canCancelCheckout, true);
  assert.equal((await s.start()).status, 404);
  assert.equal((await s.cancel('individual', subscriptions.individual.revision, 'caio', 'checkout')).status, 409);
  assert.equal((await s.cancel('individual', subscriptions.individual.revision, 'ana', 'checkout')).body.subscriptions.individual.status,
    'checkout-cancelled');
  assert.deepEqual(s.cancelledCheckouts, [s.created[0].id]);
});

test('a checkout paid during cancellation preserves the verified subscription and its credits', async t => {
  const response = Promise.withResolvers();
  const started = Promise.withResolvers();
  const s = setup(t, { cancelCheckout(id) { started.resolve(id); return response.promise; } });
  const ready = (await s.start()).body.subscriptions.individual;
  const result = s.cancel('individual', ready.revision, 'ana', 'checkout');
  const id = await started.promise;
  const payment = s.canonical();
  await s.paymentHook('PAYMENT_CONFIRMED', payment);
  response.resolve({ id, status: 'CANCELED' });
  assert.equal((await result).body.subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, catalog[0].credits);
  assert.deepEqual(s.cancelled, []);
});

test('a paid checkout reported by the cancel endpoint only unlocks credits after payment verification', async t => {
  const s = setup(t, { cancelCheckout: id => ({ id, status: 'PAID' }) });
  const ready = (await s.start()).body.subscriptions.individual;
  const result = await s.cancel('individual', ready.revision, 'ana', 'checkout');
  assert.equal(result.body.subscriptions.individual.status, 'review');
  assert.equal(result.body.subscriptions.individual.checkoutUrl, undefined);
  assert.equal(result.body.subscriptions.individual.canCancelCheckout, undefined);
  assert.equal(s.cycle('ana', 'individual'), null);
  s.initialize();
  s.canonical();
  await s.retryCancellations();
  assert.equal(s.cycle('ana', 'individual').buddyCredits, catalog[0].credits);
});

test('account deletion closes a known subscription checkout without releasing credits', async t => {
  const s = setup(t);
  await s.start();
  s.removeUser('ana');
  assert.deepEqual(s.cancelledCheckouts, [s.created[0].id]);
  assert.equal(s.cycle('ana', 'individual'), null);
});

test('a checkout created concurrently with account deletion is closed without exposing its URL', async t => {
  const response = Promise.withResolvers();
  const started = Promise.withResolvers();
  const s = setup(t, { createCheckout() { started.resolve(); return response.promise; } });
  const result = s.start();
  await started.promise;
  s.removeUser('ana');
  response.resolve();
  assert.equal((await result).status, 404);
  assert.deepEqual(s.cancelledCheckouts, [s.created[0].id]);
  assert.equal(s.cycle('ana', 'individual'), null);
});

test('recurring Sandbox is opt-in and validates account allowlist and plan entries', () => {
  assert.equal(buddySubscriptionConfig({}, 'https://budboost.test'), null);
  assert.deepEqual(buddySubscriptionConfig(sandbox, 'https://budboost.test').catalog, catalog);
  assert.throws(() => buddySubscriptionConfig(sandbox, 'http://budboost.test'));
  assert.throws(() => buddySubscriptionConfig({ ...sandbox, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: '' }, 'https://budboost.test'));
  const plans = kind => ({ ...sandbox, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([{ ...catalog[0], kind }]) });
  assert.throws(() => buddySubscriptionConfig(plans('unknown'), 'https://budboost.test'));
});

test('subscription recovery requires valid sandbox credentials and no new checkout configuration', () => {
  const env = { ...sandbox, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: '{' };
  assert.equal(buddySubscriptionConfig(env, 'https://budboost.test'), null);
  assert.deepEqual(buddySubscriptionRecoveryConfig(env), {
    apiKey: sandbox.ASAAS_SANDBOX_API_KEY, webhookToken: sandbox.ASAAS_SANDBOX_WEBHOOK_TOKEN,
  });
  assert.equal(buddySubscriptionRecoveryConfig({ ...env, ASAAS_SANDBOX_API_KEY: '$aact_prod_fixture' }), null);
  assert.equal(buddySubscriptionRecoveryConfig({ ...env, ASAAS_SANDBOX_WEBHOOK_TOKEN: '' }), null);
});

test('included AI credits can be zero only on the individual Essencial SKU', () => {
  const config = (id, kind, credits) => buddySubscriptionConfig({
    ...sandbox, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([{ ...catalog[0], id, kind, credits }]),
  }, 'https://budboost.test');
  for (const id of ['essencial', 'essential']) {
    assert.equal(config(id, 'individual', 0).catalog[0].credits, 0);
    assert.throws(() => config(id, 'individual', -1), /invalid Buddy subscription sandbox plan/);
    assert.throws(() => config(id, 'group', 0), /invalid Buddy subscription sandbox plan/);
  }
  for (const id of ['plus', 'max', 'individual-test']) {
    assert.throws(() => config(id, 'individual', 0), /invalid Buddy subscription sandbox plan/);
    assert.equal(config(id, 'individual', 1).catalog[0].credits, 1);
  }
});

test('the provider adapter deletes only the verified subscription in the Asaas Sandbox', async () => {
  const calls = [];
  const adapter = createAsaasSandbox({ apiKey: sandbox.ASAAS_SANDBOX_API_KEY, async fetchImpl(url, options) {
    calls.push([url, options.method, options.redirect]);
    return calls.length === 1 ? Response.json({ id: 'sub_a', deleted: true }) : new Response(null, { status: 404 });
  } });
  await adapter.cancelSubscription('sub_a');
  await adapter.cancelSubscription('sub_a');
  await assert.rejects(adapter.cancelSubscription('../other'), /Invalid Asaas subscription/);
  assert.deepEqual(calls, Array(2).fill(['https://api-sandbox.asaas.com/v3/subscriptions/sub_a', 'DELETE', 'error']));
});

test('checkout is browser-account scoped and pending/duplicate/expired checkouts are serialized', async t => {
  let release, started;
  const waiting = new Promise(resolve => { release = resolve; });
  const commenced = new Promise(resolve => { started = resolve; });
  const s = setup(t, { createCheckout: () => { started(); return waiting; } });
  assert.equal((await s.start(catalog[0].id, 'dora')).status, 404);
  assert.deepEqual((await s.get()).plans, catalog.slice(0, 1));
  assert.equal((await s.start(catalog[1].id, 'caio', { groupId: 'admin' })).body.code, 'billing-plan-invalid');
  const first = s.start();
  await commenced;
  assert.equal((await s.start()).body.code, 'billing-checkout-pending');
  assert.equal(s.created.length, 1);
  release();
  const result = await first;
  assert.equal(result.status, 201);
  assert.equal(result.body.subscriptions.individual.status, 'ready');
  assert.match(result.body.subscriptions.individual.checkoutUrl, /^https:\/\/sandbox\.asaas\.com\//);
  assert.equal((await s.start()).status, 200);
  assert.equal((await s.account()).access, false);
  assert.equal(s.created[0].callback.successUrl, 'https://budboost.test/#/buddy/subscriptions');
  s.advance(23 * 60_000);
  assert.equal((await s.get()).subscriptions.individual.status, 'reconciling');
  assert.equal((await s.start()).body.code, 'billing-checkout-pending');
  assert.equal(await s.checkoutHook('CHECKOUT_EXPIRED'), true);
  assert.equal((await s.get()).subscriptions.individual.canStartCheckout, true);
  assert.equal((await s.start()).status, 201);
});

test('a pending subscription cannot resume with changed terms but accepts its original verified payment', async t => {
  const s = setup(t);
  const original = (await s.start()).body.subscriptions.individual;
  const offer = catalog[0];
  for (const replacement of [{ ...offer, amountCents: 4800 }, { ...offer, credits: 7 }, { ...offer, id: 'replacement' }]) {
    s.initialize(undefined, [replacement]);
    const { plans, subscriptions } = await s.get();
    assert.deepEqual(plans, [replacement]);
    assert.equal(subscriptions.individual.checkoutUrl, undefined);
    assert.equal(subscriptions.individual.canCancelCheckout, true);
    assert.equal(subscriptions.individual.canStartCheckout, false);
    assert.equal((await s.start(replacement.id)).body.code, 'billing-checkout-pending');
  }
  s.initialize(undefined, [{ ...offer, label: 'Nome atualizado' }]);
  assert.equal((await s.start()).body.subscriptions.individual.checkoutUrl, original.checkoutUrl);

  s.initialize(undefined, [{ ...offer, amountCents: 4800, credits: 7 }]);
  await s.paymentHook('PAYMENT_CONFIRMED', s.canonical());
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, offer.credits);
  assert.equal(s.created.length, 1);
});

test('checkout eligibility applies to the exact account and offer without hiding management', async t => {
  const essential = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  let essentialEnabled = true;
  const s = setup(t, { catalog: [...catalog, essential], canCheckout: (uid, plan) =>
    essentialEnabled && uid === 'ana' && plan.id === essential.id });
  assert.deepEqual((await s.get()).plans, [essential]);
  assert.deepEqual((await s.get('caio')).plans, []);
  assert.equal((await s.get('caio')).subscriptions.individual.canStartCheckout, false);
  assert.equal((await s.start()).status, 404);
  assert.equal((await s.start(essential.id, 'caio')).status, 404);
  const result = await s.start(essential.id);
  assert.equal(result.status, 201);
  const ready = result.body.subscriptions.individual;
  assert.ok(ready.checkoutUrl);
  essentialEnabled = false;
  const pending = (await s.get()).subscriptions.individual;
  assert.equal(pending.checkoutUrl, undefined);
  assert.equal(pending.canCancelCheckout, true);
  assert.equal((await s.start(essential.id)).status, 404);
  assert.equal((await s.cancel('individual', ready.revision, 'ana', 'checkout')).status, 200);
  assert.equal(s.created.length, 1);
});

test('a late active event cannot reopen a terminal or elapsed subscription checkout', async t => {
  for (const exit of ['cancelled', 'elapsed']) {
    await t.test(exit, async t => {
      const s = setup(t, { createCheckout() { throw new Error('lost checkout response'); } });
      assert.equal((await s.start()).status, 503);
      const checkout = s.created[0];
      if (exit === 'cancelled') await s.checkoutHook('CHECKOUT_CANCELED', { ...checkout, status: 'CANCELED' });
      else s.advance(23 * 60_000);
      await s.checkoutHook('CHECKOUT_CREATED', { ...checkout, status: 'ACTIVE' });
      const pending = (await s.get()).subscriptions.individual;
      assert.equal(pending.status, exit === 'cancelled' ? 'checkout-cancelled' : 'reconciling');
      assert.equal(pending.checkoutUrl, undefined);
      assert.equal(s.appAccess('ana').tier, 'free');
      assert.equal(s.created.length, 1);
    });
  }
});

test('individual credits require canonical payment and reset once each verified monthly cycle', async t => {
  const s = setup(t);
  await s.start();
  await s.consent();
  await assert.rejects(s.checkoutHook(), /requires verification/);
  const wrong = s.canonical({ amountCents: 1, status: 'CONFIRMED' });
  await s.paymentHook('PAYMENT_CONFIRMED', wrong);
  assert.equal((await s.account()).access, false);
  const valid = { ...wrong, amountCents: catalog[0].amountCents };
  s.payments.set(valid.id, valid);
  await s.paymentHook('PAYMENT_CONFIRMED', valid, '2026-01-31T13:00:00', 'evt_finance');
  await s.paymentHook('PAYMENT_CONFIRMED', valid, '2026-01-31T13:00:00', 'evt_finance');
  assert.equal((await s.get()).subscriptions.individual.expiresAt, Date.parse('2026-02-28T03:00:00Z'));
  assert.equal((await s.account()).credits, 3);
  const requestId = `${s.now()}-${randomUUID()}`;
  assert.equal((await s.chat('ana', { requestId })).body.credits, 2);
  assert.equal((await s.chat('ana', { requestId })).body.replayed, true);
  s.initialize();
  assert.equal((await s.account()).credits, 2);
  s.advanceTo('2026-02-28');
  assert.equal((await s.account()).access, false);
  assert.equal((await s.get()).subscriptions.individual.status, 'expired');
  const renewed = s.canonical({ first: false, date: '2026-02-28' });
  await s.paymentHook('PAYMENT_CONFIRMED', renewed, '2026-02-28T10:00:00');
  assert.equal((await s.account()).credits, 3);
  assert.equal((await s.get()).subscriptions.individual.expiresAt, Date.parse('2026-03-31T03:00:00Z'));
  await s.paymentHook('PAYMENT_CONFIRMED', s.canonical({ first: false, date: '2026-02-28' }), '2026-02-28T11:00:00');
  assert.equal((await s.chat()).body.credits, 2);
  await s.paymentHook('PAYMENT_RECEIVED', renewed, '2026-02-28T12:00:00');
  assert.equal((await s.account()).credits, 2);
  assert.equal((await s.account('caio')).access, false);
});

test('confirmed Essencial checkout opens the app while Buddy uses only separately added credits', async t => {
  let generations = 0;
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, {
    catalog: [plan],
    answer: async () => {
      generations++;
      return { ok: true, answer: 'Resposta de teste.', sources: [] };
    },
  });
  await s.consent();
  assert.equal((await s.start(plan.id)).status, 201);
  assert.equal(s.appAccess('ana').tier, 'free');
  const pending = s.canonical({ status: 'PENDING' });
  await s.paymentHook('PAYMENT_CREATED', pending);
  assert.equal(s.appAccess('ana').tier, 'free');
  const paid = { ...pending, status: 'CONFIRMED' };
  s.payments.set(pending.id, paid);
  await s.paymentHook('PAYMENT_CONFIRMED', paid);
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal(s.appAccess('ana').dailyExerciseLimit, null);
  assert.equal(s.appAccess('caio').tier, 'free');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 0);
  assert.equal((await s.account()).credits, 0);
  assert.equal((await s.chat()).body.code, 'insufficient-credits');
  assert.equal(generations, 0);

  s.buddy.wallet.setGrant({ userId: 'ana', orderId: 'test-topup', credits: 1, active: true });
  const funded = await s.chat();
  assert.equal(funded.status, 200);
  assert.equal(funded.body.credits, 0);
  assert.equal(generations, 1);
  assert.equal(s.appAccess('ana').tier, 'essential');
  s.initialize();
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal((await s.chat()).body.code, 'insufficient-credits');
});

test('an Essencial renewal can retry the same notice after cancellation until the payment day is known', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  const renewalDay = '2026-02-28';
  assert.equal((await s.start(plan.id)).status, 201);
  s.canonical();
  await s.checkoutHook();
  assert.equal(s.appAccess('ana').tier, 'essential');

  s.advanceTo(renewalDay);
  const renewal = s.canonical({ first: false, date: renewalDay, status: 'PENDING', paymentDate: null });
  await s.paymentHook('PAYMENT_CREATED', renewal, renewalDay + 'T09:00:00');
  const { revision } = (await s.get()).subscriptions.individual;
  assert.equal((await s.cancel('individual', revision)).status, 200);
  assert.equal(s.appAccess('ana').tier, 'free');

  const paid = { ...renewal, status: 'CONFIRMED' };
  s.payments.set(paid.id, paid);
  const deliver = () => s.paymentHook('PAYMENT_CONFIRMED', paid, renewalDay + 'T09:01:00', 'evt_renewal_paid');
  await assert.rejects(deliver(), /requires verification/);
  assert.equal(s.appAccess('ana').tier, 'free');

  s.initialize(new Set(['caio']));
  assert.deepEqual((await s.get()).plans, []);
  s.payments.set(paid.id, { ...paid, paymentDate: renewalDay });
  assert.equal(await deliver(), true);
  assert.equal(await deliver(), true);
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal(s.appAccess('ana').expiresAt, Date.parse('2026-03-31T03:00:00Z'));
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 0);
  assert.equal((await s.account()).credits, 0);
  assert.equal((await s.get()).subscriptions.individual.status, 'cancelled');
});

test('the shared inbox resumes an Essencial renewal after the payment detail confirms the bound subscription', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  assert.equal((await s.start(plan.id)).status, 201);
  s.canonical();
  await s.checkoutHook();
  assert.equal(s.appAccess('ana').tier, 'essential');

  const day = '2026-02-28';
  s.advanceTo(day);
  assert.equal(s.appAccess('ana').tier, 'free');
  const renewal = s.canonical({ first: false, date: day, status: 'RECEIVED' });
  const conflicting = s.canonical({ first: false, date: day, status: 'RECEIVED', subscriptionId: 'another-subscription' });
  s.payments.set(renewal.id, { ...renewal, subscriptionId: null });
  const receipt = { id: 'evt_essential_renewal_missing_link', type: 'PAYMENT_RECEIVED', at: day + 'T11:00:00', payment: renewal };
  const inbox = s.openInbox();
  assert.equal(inbox.accept({ ...receipt, id: 'evt_wrong_subscription', payment: { ...renewal, id: conflicting.id } }), true);
  assert.equal(inbox.accept(receipt), true);
  assert.equal(await inbox.run(), 2);
  assert.equal(s.appAccess('ana').tier, 'free');
  assert.equal(inbox.accept(receipt), false);

  s.initialize(new Set(['caio']));
  const recovered = s.openInbox();
  s.payments.set(renewal.id, { ...renewal, amountCents: null });
  s.advance(5_000);
  assert.equal(await recovered.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'free');

  s.payments.set(renewal.id, renewal);
  s.advance(10_000);
  assert.equal(await recovered.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal(s.appAccess('ana').expiresAt, Date.parse('2026-03-31T03:00:00Z'));
  assert.equal(s.appAccess('caio').tier, 'free');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 0);
  assert.equal((await s.account()).credits, 0);
  assert.deepEqual((await s.get()).plans, []);
  assert.equal(s.created.length, 1);
  assert.equal(recovered.accept(receipt), false);
  assert.equal(await recovered.run(), 0);
});

test('a final Essencial refund with an incomplete link suspends only the known cycle and finishes after restart', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  assert.equal((await s.start(plan.id)).status, 201);
  const paid = s.canonical();
  await s.checkoutHook();
  assert.equal(s.appAccess('ana').tier, 'essential');

  const refunded = { ...paid, status: 'REFUNDED', refundedAmountCents: paid.amountCents };
  const notice = { id: 'evt_essential_refund_missing_link', type: 'PAYMENT_REFUNDED', at: '2026-01-31T12:10:00', payment: refunded };
  const inbox = s.openInbox();
  s.payments.set(paid.id, { ...refunded, subscriptionId: 'wrong-subscription' });
  assert.equal(inbox.accept({ ...notice, id: 'evt_refund_wrong_link' }), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'essential');

  s.payments.set(paid.id, { ...refunded, subscriptionId: null });
  const unrelated = s.canonical({ first: false, status: 'REFUNDED', subscriptionId: null, refundedAmountCents: paid.amountCents });
  assert.equal(inbox.accept({ ...notice, id: 'evt_refund_unknown_charge', payment: { ...refunded, id: unrelated.id } }), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'essential');

  assert.equal(inbox.accept(notice), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'free');
  assert.equal(s.cycle('ana', 'individual'), null);
  s.initialize();
  assert.equal(s.appAccess('ana').tier, 'free');

  s.payments.set(paid.id, refunded);
  s.advance(5_000);
  const recovered = s.openInbox();
  assert.equal(await recovered.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'free');
  assert.equal((await s.get()).subscriptions.individual.status, 'reversed');
  assert.equal(recovered.accept(notice), false);
  assert.equal(await recovered.run(), 0);
  s.payments.set(paid.id, paid);
  await s.paymentHook('PAYMENT_RECEIVED', paid, '2026-01-31T12:30:00');
  assert.equal(s.appAccess('ana').tier, 'free');
});

test('a known payment day after cancellation does not restore Essencial for an earlier cycle', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  assert.equal((await s.start(plan.id)).status, 201);
  s.canonical();
  await s.checkoutHook();
  s.advanceTo('2026-02-28');
  const { revision } = (await s.get()).subscriptions.individual;
  assert.equal((await s.cancel('individual', revision)).status, 200);

  s.advanceTo('2026-03-01');
  const late = s.canonical({ first: false, date: '2026-02-28', paymentDate: '2026-03-01' });
  assert.equal(await s.paymentHook('PAYMENT_CONFIRMED', late, '2026-03-01T12:00:00'), true);
  assert.equal(s.appAccess('ana').tier, 'free');
  assert.equal(s.cycle('ana', 'individual'), null);
});

test('a rescheduled payment received after cancellation still needs proof it was paid before cancellation', async t => {
  for (const [day, tier] of [['2026-03-30', 'essential'], ['2026-03-31', 'free']]) {
    await t.test(day, async t => {
      const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
      const s = setup(t, { catalog: [plan] });
      await s.start(plan.id);
      s.canonical();
      await s.checkoutHook();
      s.advanceTo('2026-03-30');
      const payment = s.canonical({ first: false, date: '2026-03-30', paymentDate: day });
      const { revision } = (await s.get()).subscriptions.individual;
      assert.equal((await s.cancel('individual', revision)).status, 200);
      assert.equal(s.variants.has(payment.subscriptionId), false);

      s.initialize();
      s.advanceTo('2026-03-31');
      const late = await s.paymentHook('PAYMENT_CONFIRMED', payment, '2026-03-31T13:00:00');
      assert.equal(late, true);
      assert.equal(s.appAccess('ana').tier, tier);
      assert.equal(s.created.length, 1);
    });
  }
});

test('chargebacks suspend a cycle while Asaas catches up and late receipts cannot undo a refund', async t => {
  const s = setup(t);
  await s.start();
  const payment = s.canonical();
  const restored = (type, at, key) => s.paymentHook(type, payment, '2026-01-31T' + at, key);
  await restored('PAYMENT_CONFIRMED', '12:00:00');
  await assert.rejects(restored('PAYMENT_CHARGEBACK_REQUESTED', '13:00:00', 'same-chargeback'), /requires verification/);
  assert.equal((await s.get()).subscriptions.individual.status, 'reversed');
  await restored('PAYMENT_RECEIVED', '11:00:00');
  assert.equal((await s.account()).access, false);
  s.payments.set(payment.id, { ...payment, status: 'CHARGEBACK_REQUESTED' });
  await restored('PAYMENT_CHARGEBACK_REQUESTED', '13:00:00', 'same-chargeback');
  s.payments.set(payment.id, payment);
  await restored('PAYMENT_CONFIRMED', '14:00:00');
  assert.equal((await s.account()).credits, 3);
  await restored('PAYMENT_CHARGEBACK_REQUESTED', '13:00:00');
  assert.equal((await s.account()).credits, 3);
  s.payments.set(payment.id, { ...payment, refundedAmountCents: 100, originalDueDate: '2026-02-28', dueDate: '2026-02-28' });
  await restored('PAYMENT_PARTIALLY_REFUNDED', '15:00:00');
  s.payments.set(payment.id, payment);
  await restored('PAYMENT_RECEIVED', '16:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'reversed');
  assert.equal((await s.account()).access, false);
});

test('an older receipt cannot activate Essencial while the first chargeback is pending in the inbox', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  assert.equal((await s.start(plan.id)).status, 201);
  const paid = s.canonical();
  const notice = (type, id, time) => ({ type, id, at: '2026-01-31T' + time, payment: paid });
  let inbox = s.openInbox();
  inbox.accept(notice('PAYMENT_CHARGEBACK_REQUESTED', 'evt_newer_chargeback', '11:02:00'));
  inbox.accept(notice('PAYMENT_CONFIRMED', 'evt_older_receipt', '11:01:00'));
  assert.equal(await inbox.run(), 2);
  assert.equal(s.appAccess('ana').tier, 'free');
  assert.equal((await s.get()).subscriptions.individual.status, 'reversed');

  s.initialize(new Set(['caio']));
  inbox = s.openInbox();
  assert.equal(await inbox.run(), 0);
  assert.equal(s.appAccess('ana').tier, 'free');
  s.advance(5_000);
  s.payments.set(paid.id, { ...paid, status: 'CHARGEBACK_REQUESTED' });
  assert.equal(await inbox.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'free');

  s.payments.set(paid.id, paid);
  assert.equal(inbox.accept(notice('PAYMENT_RESTORED', 'evt_latest_restoration', '11:03:00')), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 0);
  assert.equal(s.appAccess('caio').tier, 'free');
});

for (const heldBeforeReceipt of [true, false]) {
  test(`a confirmed Buddy recovery pending before restart restores only the original cycle and unused credits (earlier hold: ${heldBeforeReceipt})`, async t => {
    const plan = { ...catalog[0], id: 'plus' };
    const s = setup(t, { catalog: [plan] });
    await s.start(plan.id);
    const paid = s.canonical();
    const notice = (type, id, minute, payment = paid) => ({ type, id, at: '2026-01-31T12:' + minute + ':00', payment });
    let inbox = s.openInbox();
    inbox.accept(notice('PAYMENT_CONFIRMED', 'initial-receipt', '00'));
    await inbox.run();
    assert.equal(s.appAccess('ana').tier, 'essential');
    const original = s.cycle('ana', 'individual');
    await s.consent();
    assert.equal((await s.chat()).status, 200);
    assert.equal((await s.account()).credits, 2);

    const held = { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL' };
    s.payments.set(paid.id, held);
    if (heldBeforeReceipt) {
      s.payments.set(paid.id, { ...held, checkoutId: null, invalidLink: true });
      inbox.accept(notice('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'hold', '03', held));
      await inbox.run();
      assert.equal(s.appAccess('ana').tier, 'free');
      s.payments.set(paid.id, held);
      inbox.accept(notice('PAYMENT_RECEIVED', 'older-receipt', '02'));
      inbox.accept(notice('PAYMENT_RECEIVED', 'divergent-receipt', '05', { ...paid, reference: 'another-order' }));
      assert.equal(await inbox.run(), 2);
      s.payments.set(paid.id, { ...paid, checkoutId: null, status: 'RECEIVED', invalidLink: true });
      inbox.accept(notice('PAYMENT_RECEIVED', 'malformed-payment-detail', '05'));
      assert.equal(await inbox.run(), 1);
      assert.equal(s.appAccess('ana').tier, 'free');
      s.payments.set(paid.id, held);
    }
    const restored = notice('PAYMENT_RECEIVED', 'restored-receipt', '04');
    assert.equal(inbox.accept(restored), true);
    assert.equal(await inbox.run(), 1);
    assert.equal(s.appAccess('ana').tier, 'free');

    s.payments.set(paid.id, { ...paid, status: 'RECEIVED' });
    s.advance(10 * 60_000);
    s.initialize();
    inbox = s.openInbox();
    inbox.start();
    try {
      await eventually(() => s.appAccess('ana').tier === 'essential');
    } finally { inbox.stop(); }
    assert.deepEqual(s.cycle('ana', 'individual'), original);
    assert.equal((await s.account()).credits, 2);
    assert.equal(inbox.accept(restored), false);
    assert.equal(await inbox.run(), 0);
    assert.equal((await s.account()).credits, 2);

    s.payments.set(paid.id, { ...paid, status: 'REFUNDED', refundedAmountCents: paid.amountCents });
    inbox.accept(notice('PAYMENT_REFUNDED', 'final-refund', '06'));
    assert.equal(await inbox.run(), 1);
    s.payments.set(paid.id, { ...paid, status: 'RECEIVED' });
    inbox.accept(notice('PAYMENT_RECEIVED', 'after-final-refund', '07'));
    assert.equal(await inbox.run(), 1);
    assert.equal(s.appAccess('ana').tier, 'free');
    assert.equal((await s.account()).access, false);
  });
}

test('a final recurring refund holds through a failed lookup, restart and lagging receipts', async t => {
  let lookupUnavailable = false;
  const s = setup(t, { provider: { async lookupPayment(id) {
    if (lookupUnavailable) throw new Error('fixture lookup unavailable');
    return s.payments.get(id);
  } } });
  await s.start();
  const paid = s.canonical();
  await s.paymentHook('PAYMENT_CONFIRMED', paid, '2026-01-31T12:00:00', 'evt_paid');
  assert.equal((await s.account()).credits, 3);
  const refund = () => s.paymentHook('PAYMENT_REFUNDED', paid, '2026-01-31T12:05:00', 'evt_final_refund');

  lookupUnavailable = true;
  await assert.rejects(refund(), /requires verification/);
  assert.equal((await s.account()).access, false);
  s.initialize();
  lookupUnavailable = false;
  s.payments.set(paid.id, { ...paid, status: 'REFUND_IN_PROGRESS', refundPending: true });
  await assert.rejects(refund(), /requires verification/);
  s.payments.set(paid.id, paid);
  await s.paymentHook('PAYMENT_RECEIVED', paid, '2026-01-31T12:06:00', 'evt_receipt_stale');
  assert.equal((await s.account()).access, false);

  s.payments.set(paid.id, { ...paid, status: 'REFUNDED', refundedAmountCents: 1400 });
  await refund();
  await refund();
  s.initialize();
  s.payments.set(paid.id, paid);
  await s.paymentHook('PAYMENT_RECEIVED', paid, '2026-01-31T12:07:00', 'evt_lag_after_final');
  assert.equal((await s.get()).subscriptions.individual.status, 'reversed');
  assert.equal((await s.account()).access, false);
});

test('an expired subscription at initial linkage keeps only the confirmed paid period', async t => {
  const s = setup(t);
  await s.start();
  const first = s.canonical();
  s.variants.set(first.subscriptionId, { ...s.variants.get(first.subscriptionId), status: 'EXPIRED' });
  await s.checkoutHook();
  const plan = (await s.get()).subscriptions.individual;
  assert.equal(plan.status, 'cancelled');
  assert.equal(plan.canCancel, false);
  assert.equal(plan.canStartCheckout, false);
  assert.equal((await s.account()).credits, 3);
  s.advanceTo('2026-02-28');
  const allegedRenewal = s.canonical({ date: '2026-02-28', first: false });
  await s.paymentHook('PAYMENT_CONFIRMED', allegedRenewal, '2026-02-28T11:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'expired');
  assert.equal((await s.account()).access, false);
});

test('an inactive recurrence preserves the paid cycle and needs canonical reactivation to grant a new one', async t => {
  const s = setup(t);
  await s.start();
  const first = s.canonical();
  const canonical = s.variants.get(first.subscriptionId);
  s.variants.set(first.subscriptionId, { ...canonical, status: 'INACTIVE' });
  await s.checkoutHook();
  assert.equal((await s.get()).subscriptions.individual.status, 'reconciling');
  assert.equal((await s.get()).subscriptions.individual.canCancel, true);
  assert.equal((await s.account()).credits, 3);
  s.advanceTo('2026-02-28');
  const renewal = s.canonical({ date: '2026-02-28', first: false });
  await assert.rejects(s.paymentHook('PAYMENT_CONFIRMED', renewal, '2026-02-28T11:00:00'), /requires verification/);
  assert.equal((await s.account()).access, false);
  s.variants.set(first.subscriptionId, canonical);
  await s.paymentHook('PAYMENT_CONFIRMED', renewal, '2026-02-28T12:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal((await s.account()).credits, 3);
});

test('a known pending renewal needs canonical reactivation before it can grant a cycle', async t => {
  const s = setup(t);
  await s.start();
  const first = s.canonical();
  await s.checkoutHook();
  const subscription = s.variants.get(first.subscriptionId);
  const pending = s.canonical({ date: '2026-02-28', first: false, status: 'PENDING', paymentDate: null });
  await s.paymentHook('PAYMENT_CREATED', pending, '2026-02-21T13:00:00');
  const inactive = { ...subscription, status: 'INACTIVE' };
  s.variants.set(inactive.id, inactive);
  await s.subscriptionHook(inactive);

  s.advanceTo('2026-02-28');
  const renewed = { ...pending, status: 'CONFIRMED', paymentDate: '2026-02-28' };
  s.payments.set(renewed.id, renewed);
  const confirm = () => s.paymentHook('PAYMENT_CONFIRMED', renewed, '2026-02-28T13:00:00', 'pending-then-paid');
  await assert.rejects(confirm(), /requires verification/);
  assert.equal(s.cycle('ana', 'individual'), null);
  s.payments.set(first.id, { ...first, status: 'REFUNDED', refundedAmountCents: first.amountCents });
  assert.equal(await s.paymentHook('PAYMENT_REFUNDED', first, '2026-02-28T13:01:00'), true);

  s.initialize();
  s.variants.set(subscription.id, subscription);
  assert.equal(await confirm(), true);
  const paidCycle = s.cycle('ana', 'individual');
  assert.equal(paidCycle?.startsAt, Date.parse('2026-02-28T03:00:00Z'));
  s.variants.set(inactive.id, inactive);
  await s.subscriptionHook(inactive);
  assert.equal(await s.paymentHook('PAYMENT_RECEIVED', renewed, '2026-02-28T14:00:00'), true);
  assert.deepEqual(s.cycle('ana', 'individual'), paidCycle);
});

test('a chargeback recovery can reopen an existing paid cycle but not start a new cycle while the subscription is inactive', async t => {
  for (const kind of ['individual', 'group']) await t.test(kind, async t => {
    const s = setup(t);
    const plan = catalog.find(item => item.kind === kind);
    if (kind === 'group') assert.equal((await s.setGroup()).status, 200);
    const groupId = kind === 'group' ? s.buddy.groupSubscriptionTarget('ana') : undefined;
    const consumer = kind === 'group' ? 'caio' : 'ana';
    const spend = async () => s.chat(consumer, { funding: kind, fundingKey: (await s.account(consumer)).fundingKey });
    const activeCycle = () => s.cycle('ana', kind, groupId);
    const notice = (type, id, at, payment) => ({ type, id, at, payment });
    await s.consent(consumer);
    assert.equal((await s.start(plan.id)).status, 201);
    const first = s.canonical();
    await s.checkoutHook();
    const originalCycle = activeCycle();
    assert.equal((await spend()).body.credits, plan.credits - 1);

    // Existing journals can have a paid cycle from before the billing anchor was recorded.
    if (groupId) s.seedPaidPaymentWithoutAnchor(first.id);
    const subscribed = s.variants.get(first.subscriptionId);
    const inactive = { ...subscribed, status: 'INACTIVE' };
    s.variants.set(inactive.id, inactive);
    await s.subscriptionHook(inactive);
    assert.equal((await s.account(consumer)).credits, plan.credits - 1);

    const heldFirst = { ...first, status: 'AWAITING_CHARGEBACK_REVERSAL' };
    s.payments.set(first.id, heldFirst);
    await s.paymentHook('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', heldFirst, '2026-01-31T12:01:00');
    s.initialize();
    assert.equal(activeCycle(), null);
    const restoredFirst = { ...first, status: 'RECEIVED' };
    s.payments.set(first.id, restoredFirst);
    await s.paymentHook('PAYMENT_RECEIVED', restoredFirst, '2026-01-31T12:02:00');
    assert.deepEqual(activeCycle(), originalCycle);
    assert.equal((await s.account(consumer)).credits, plan.credits - 1);
    if (groupId) {
      s.initialize();
      assert.deepEqual(activeCycle(), originalCycle);
      s.payments.set(first.id, heldFirst);
      await s.paymentHook('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', heldFirst, '2026-01-31T12:03:00');
      s.initialize();
      assert.equal(activeCycle(), null);
      s.payments.set(first.id, restoredFirst);
      await s.paymentHook('PAYMENT_RECEIVED', restoredFirst, '2026-01-31T12:04:00');
      assert.deepEqual(activeCycle(), originalCycle);
      assert.equal((await s.account(consumer)).credits, plan.credits - 1);
    }

    const day = '2026-02-28';
    s.advanceTo(day);
    assert.equal((await s.account(consumer)).access, false);
    const heldRenewal = s.canonical({ first: false, date: day, status: 'AWAITING_CHARGEBACK_REVERSAL' });
    const inbox = s.openInbox();
    inbox.accept(notice('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'hold-before-first-grant', day + 'T09:00:00', heldRenewal));
    assert.equal(await inbox.run(), 1);

    const restored = { ...heldRenewal, status: 'RECEIVED' };
    s.payments.set(restored.id, restored);
    const receipt = notice('PAYMENT_RECEIVED', 'new-cycle-recovery', day + 'T10:00:00', restored);
    assert.equal(inbox.accept(receipt), true);
    assert.equal(await inbox.run(), 1);
    assert.equal(activeCycle(), null);
    assert.equal((await s.account(consumer)).access, false);

    // Pausing new checkout access still allows the original receipt to be verified after restart.
    s.initialize(new Set(['caio']));
    const recovered = s.openInbox();
    s.variants.set(subscribed.id, { ...subscribed, cycle: null });
    s.advance(5_000);
    assert.equal(await recovered.run(), 1);
    assert.equal(activeCycle(), null);
    s.variants.set(subscribed.id, subscribed);
    s.advance(10_000);
    assert.equal(await recovered.run(), 1);
    assert.deepEqual((await s.get()).plans, []);
    assert.equal(activeCycle()?.startsAt, Date.parse(day + 'T03:00:00Z'));
    assert.equal((await s.account(consumer)).credits, plan.credits);
    assert.equal((await spend()).body.credits, plan.credits - 1);
    assert.equal(recovered.accept(receipt), false);
    assert.equal(await recovered.run(), 0);
    assert.equal((await s.account(consumer)).credits, plan.credits - 1);

    const refunded = { ...restored, status: 'REFUNDED', refundedAmountCents: restored.amountCents };
    s.payments.set(refunded.id, refunded);
    await s.paymentHook('PAYMENT_REFUNDED', refunded, day + 'T11:00:00');
    s.payments.set(restored.id, restored);
    await s.paymentHook('PAYMENT_RECEIVED', restored, day + 'T12:00:00');
    assert.equal(activeCycle(), null);
    assert.equal((await s.account(consumer)).access, false);
    assert.equal(s.created.length, 1);
  });
});

test('a verified Essencial reactivation renews on the changed date across restarts', async t => {
  const plan = { ...catalog[0], id: 'essencial', label: 'Essencial', credits: 0 };
  const s = setup(t, { catalog: [plan] });
  assert.equal((await s.start(plan.id)).status, 201);
  const first = s.canonical();
  await s.checkoutHook();
  assert.equal(s.appAccess('ana').expiresAt, Date.parse('2026-02-28T03:00:00Z'));
  const subscription = s.variants.get(first.subscriptionId);
  const inactive = { ...subscription, status: 'INACTIVE' };
  s.variants.set(inactive.id, inactive);
  await s.subscriptionHook(inactive);
  s.advanceTo('2026-03-30');
  assert.equal(s.appAccess('ana').tier, 'free');
  const renewal = s.canonical({ date: '2026-03-30', first: false });
  await assert.rejects(s.paymentHook('PAYMENT_CONFIRMED', renewal, '2026-03-30T12:00:00'), /requires verification/);

  const reactivated = { ...subscription, nextDueDate: '2026-03-30' };
  s.variants.set(reactivated.id, reactivated);
  await s.subscriptionHook(reactivated);
  await s.paymentHook('PAYMENT_CONFIRMED', renewal, '2026-03-30T13:00:00');
  s.initialize();
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.appAccess('ana').tier, 'essential');
  assert.equal(s.appAccess('ana').expiresAt, Date.parse('2026-04-30T03:00:00Z'));
  assert.equal(s.appAccess('caio').tier, 'free');
  assert.equal(s.cycle('ana', 'individual').buddyCredits, 0);
  assert.equal(s.created.length, 1);

  s.payments.set(renewal.id, { ...renewal, status: 'REFUNDED', refundedAmountCents: plan.amountCents });
  await s.paymentHook('PAYMENT_REFUNDED', renewal, '2026-03-30T14:00:00');
  s.initialize();
  assert.equal(s.appAccess('ana').tier, 'free');

  for (const [date, next] of [['2026-04-30', '2026-05-30'], ['2026-05-30', '2026-06-30']]) {
    s.advanceTo(date);
    assert.equal(s.appAccess('ana').tier, 'free');
    const payment = s.canonical({ date, first: false });
    const confirm = () => s.paymentHook('PAYMENT_CONFIRMED', payment, `${date}T13:00:00`, `renewal-${date}`);
    await confirm();
    s.initialize();
    await confirm();
    assert.equal(s.appAccess('ana').tier, 'essential');
    assert.equal(s.appAccess('ana').expiresAt, Date.parse(next + 'T03:00:00Z'));
  }
});

test('a pending charge on the old day cannot block the verified new day or grant a second overlapping period', async t => {
  const s = setup(t);
  await s.start();
  s.canonical();
  await s.checkoutHook();
  const pending = s.canonical({ date: '2026-03-31', first: false, status: 'PENDING', paymentDate: null });
  await s.paymentHook('PAYMENT_CREATED', pending, '2026-03-20T13:00:00');
  s.advanceTo('2026-03-30');
  const rescheduled = s.canonical({ date: '2026-03-30', first: false });
  await s.paymentHook('PAYMENT_CONFIRMED', rescheduled, '2026-03-30T13:00:00');
  s.initialize();
  const renewed = s.cycle('ana', 'individual');
  assert.equal(renewed?.startsAt, Date.parse('2026-03-30T03:00:00Z'));

  s.advanceTo('2026-03-31');
  const competing = { ...pending, status: 'CONFIRMED', paymentDate: '2026-03-31' };
  s.payments.set(competing.id, competing);
  await s.paymentHook('PAYMENT_CONFIRMED', competing, '2026-03-31T13:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'review');
  assert.deepEqual(s.cycle('ana', 'individual'), renewed);
});

test('the verified next due date resolves a short month when the changed-day payment arrives out of order', async t => {
  const s = setup(t);
  await s.start();
  const first = s.canonical();
  await s.checkoutHook();
  const subscription = s.variants.get(first.subscriptionId);
  const inactive = { ...subscription, status: 'INACTIVE' };
  s.variants.set(inactive.id, inactive);
  await s.subscriptionHook(inactive);

  s.advanceTo('2026-04-30');
  const reactivated = { ...subscription, nextDueDate: '2026-05-30' };
  s.variants.set(reactivated.id, reactivated);
  await s.subscriptionHook(reactivated);
  for (const date of ['2026-04-30', '2026-03-30']) {
    await s.paymentHook('PAYMENT_CONFIRMED', s.canonical({ date, first: false }), date + 'T13:00:00');
  }
  s.initialize();
  assert.equal(s.cycle('ana', 'individual').expiresAt, Date.parse('2026-05-30T03:00:00Z'));
  s.advanceTo('2026-05-30');
  await s.paymentHook('PAYMENT_CONFIRMED', s.canonical({ date: '2026-05-30', first: false }), '2026-05-30T13:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'active');
  assert.equal(s.cycle('ana', 'individual').expiresAt, Date.parse('2026-06-30T03:00:00Z'));
});

test('a first payment with an incompatible due date cannot change the subscription schedule', async t => {
  const s = setup(t);
  await s.start();
  s.advanceTo('2026-02-01');
  const payment = s.canonical({ date: '2026-02-01' });
  await s.paymentHook('PAYMENT_CONFIRMED', payment, '2026-02-01T13:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'review');
  assert.equal(s.appAccess('ana').tier, 'free');
});

test('a rescheduled renewal that overlaps an existing cycle stays in review without granting access', async t => {
  const s = setup(t);
  await s.start();
  const paid = s.canonical();
  await s.checkoutHook();
  s.advanceTo('2026-02-28');
  const details = s.canonical({ subId: paid.subscriptionId, date: '2026-02-27', first: false });
  await s.paymentHook('PAYMENT_CONFIRMED', details, '2026-02-28T11:00:00');
  assert.equal((await s.get()).subscriptions.individual.status, 'review');
  assert.equal((await s.account()).access, false);
});

test('group renewals preserve the anchored balance and cancellation after the owner leaves the checkout pilot', async t => {
  const s = setup(t);
  const group = (await s.setGroup()).body.group;
  assert.equal((await s.start(catalog[1].id, 'caio')).body.code, 'billing-plan-invalid');
  await s.consent('caio');
  await s.start(catalog[1].id, 'ana', { groupId: 'someone-else' });
  assert.equal((await s.setGroup({ action: 'close', revision: group.revision })).body.code, 'group-billing-active');
  const first = s.canonical({ reference: null });
  // Asaas may omit the external reference on the payment. The existing checkout binding is sufficient.
  await s.checkoutHook();
  s.initialize(new Set(['caio']));
  assert.deepEqual((await s.get()).plans, []);
  assert.equal((await s.start(catalog[1].id)).status, 404);
  const send = async () => s.chat('caio', { funding: 'group', fundingKey: (await s.account('caio')).fundingKey });
  assert.equal((await s.account('caio')).credits, 5);
  assert.equal((await send()).body.credits, 4);
  s.advanceTo('2026-02-28');
  assert.equal((await s.account('caio')).access, false);
  await s.paymentHook('PAYMENT_CONFIRMED', s.canonical({ checkout: s.created[0], subId: first.subscriptionId, first: false, date: '2026-02-28' }),
    '2026-02-28T14:00:00');
  assert.equal((await s.account('caio')).credits, 5);
  assert.equal((await send()).body.credits, 4);
  const status = (await s.get()).subscriptions.group;
  assert.equal((await s.cancel('group', status.revision, 'caio')).status, 409);
  const results = await Promise.all([s.cancel('group', status.revision), s.cancel('group', status.revision)]);
  assert.ok(results.every(result => result.status === 200));
  assert.deepEqual(s.cancelled, [first.subscriptionId]);
  assert.equal((await s.get()).subscriptions.group.status, 'cancelled');
  assert.equal((await s.account('caio')).credits, 4);
  s.advanceTo('2026-03-31');
  assert.equal((await s.account('caio')).access, false);
  const closed = await s.setGroup({ action: 'close', revision: group.revision });
  assert.equal(closed.status, 200);
  await s.setGroup({ revision: closed.body.group.revision, memberIds: ['dora'], limit: 2 });
  const late = s.canonical({ checkout: s.created[0], subId: first.subscriptionId, first: false, date: '2026-03-31' });
  await s.paymentHook('PAYMENT_CONFIRMED', late, '2026-03-31T14:00:00');
  assert.equal((await s.account('dora')).credits, 2);
  assert.equal((await s.account('caio')).access, false);
});

test('an Asaas callback for an old group never transfers benefits to the new group', async t => {
  let groupId = 'group-before';
  let attempts = 0;
  const s = setup(t, { groupTarget: uid => uid === 'ana' ? groupId : null, ownsGroup: (uid, id) => uid === 'ana' && id === groupId,
    cancelSubscription() { if (++attempts === 1) throw new Error('provider temporarily down'); } });
  await s.start(catalog[1].id);
  const payment = s.canonical();
  groupId = 'replacement';
  await assert.rejects(s.paymentHook('PAYMENT_CONFIRMED', payment, '2026-01-31T12:00:00', 'retry-close'), /temporarily down/);
  assert.equal(s.cycle('ana', 'group', 'replacement'), null);
  assert.equal(s.cycle('ana', 'group', 'group-before'), null);
  await s.paymentHook('PAYMENT_CONFIRMED', payment, '2026-01-31T12:00:00', 'retry-close');
  assert.deepEqual(s.cancelled, Array(2).fill(payment.subscriptionId));
});

test('the normalized webhook maps provider events without using client-supplied redirect state', () => {
  const event = normalizeAsaasWebhook({ id: 'evt_1', event: 'PAYMENT_CONFIRMED', dateCreated: '2026-01-31 15:00:00',
    payment: { id: 'pay_1', subscription: 'sub_1', checkoutSession: 'cks_1', value: 14, billingType: 'CREDIT_CARD',
      status: 'CONFIRMED', originalDueDate: firstDay } });
  assert.equal(event.payment.subscriptionId, 'sub_1');
  assert.equal(event.payment.checkoutId, 'cks_1');
  assert.equal(event.payment.amountCents, 1400);
  assert.equal(event.at, '2026-01-31T15:00:00');
});
