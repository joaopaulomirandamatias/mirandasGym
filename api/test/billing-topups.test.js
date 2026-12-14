import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAsaasSandbox, normalizeAsaasWebhook } from '../billing/asaas.js';
import { createAsaasInbox } from '../billing/asaas-inbox.js';
import { buddyTopupAccounts, buddyTopupConfig, buddyTopupRecoveryConfig } from '../billing/topups-config.js';
import { createBuddyTopups } from '../billing/topups-routes.js';

const origin = 'https://budboost.example';
const fixture = { id: 'fixture', label: 'Pacote Sandbox para teste', credits: 11, amountCents: 765 };
const sharedPack = { ...fixture, id: 'compartilhado', sources: ['group', 'trainer'] };
const groupTarget = { source: 'group', scopeId: 'fixture-group', targetKey: 'fixture-opaque-group' };
const trainerTarget = { source: 'trainer', scopeId: 'fixture-trainer', targetKey: 'fixture-opaque-trainer' };
const purchase = (target = groupTarget) => ({ packId: sharedPack.id, source: target.source, targetKey: target.targetKey });
const env = {
  ASAAS_BUDDY_TOPUPS_SANDBOX: '1', ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'ana,caio',
  ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([fixture]),
  ASAAS_SANDBOX_API_KEY: 'fixture-sandbox-only', ASAAS_SANDBOX_WEBHOOK_TOKEN: 'fixture-token-used-only-in-local-tests',
};
const endpoint = ' /api/billing/buddy/topups';
const checkoutId = 'sandbox-checkout-one';
const id = 'pay_sandbox_one';
const at = min => `2026-12-05 11:${String(min).padStart(2, '0')}:00`;

function setup(t, packs = [fixture]) {
  const cfg = buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify(packs) }, origin);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-topups-'));
  const file = path.join(directory, 'orders.json');
  const s = { calls: [], grants: new Map(), changes: 0, sharedGrants: new Map(), sharedChanges: 0, targets: new Map(),
    eligible: new Set(['ana', 'caio']), lookup: new Map(), list: [], checkoutHook: null, failAfterGrant: false, failAfterSharedGrant: false,
    failBeforeGrant: false, confirmedCheckoutIds: new Set(),
    lookupUnavailable: false, cancelHook: null, listHook: null,
    now: Date.parse('2026-12-05T12:00:00Z') };
  const provider = createAsaasSandbox({ ...cfg, fetchImpl: async (url, options) => {
    const request = new URL(url);
    assert.equal(request.origin, 'https://api-sandbox.asaas.com');
    assert.equal(options.redirect, 'error');
    const body = options.body ? JSON.parse(options.body) : null;
    s.calls.push({ request, method: options.method, body });
    if (request.pathname === '/v3/checkouts') {
      const response = s.checkoutHook ? await s.checkoutHook(body) : Response.json({ id: checkoutId, link: 'https://www.asaas.com/invalid' });
      if (response.ok) s.confirmedCheckoutIds.add((await response.clone().json()).id);
      return response;
    }
    if (request.pathname.startsWith('/v3/checkouts/') && request.pathname.endsWith('/cancel')) {
      assert.equal(options.method, 'POST');
      return s.cancelHook?.(request.pathname.split('/')[3]) ?? new Response(null, { status: 404 });
    }
    if (request.pathname === '/v3/payments') {
      const checkout = request.searchParams.get('checkoutSession');
      assert.ok(s.confirmedCheckoutIds.has(checkout) || s.orders().some(order => order.checkoutId === checkout));
      if (s.listHook) return s.listHook();
      return Response.json({ hasMore: false, data: s.list });
    }
    if (s.lookupUnavailable) return new Response(null, { status: 503 });
    const row = s.lookup.get(request.pathname.split('/').at(-1));
    return row ? Response.json(row) : new Response(null, { status: 404 });
  } });
  const make = options => createBuddyTopups({
    cfg, file, provider, now: () => s.now,
    readSession: req => req.web && req.userId ? { id: req.userId } : null,
    readBody: async req => req.body || {},
    json: (res, status, body, headers) => Object.assign(res, { status, body, headers }),
    wallet: {
      eligible: uid => s.eligible.has(uid),
      sharedTopupTargets: uid => s.targets.get(uid) ?? [],
      setGrant(grant) {
        if (s.failBeforeGrant) { s.failBeforeGrant = false; throw new Error('simulated interruption before wallet write'); }
        const key = grant.userId + ':' + grant.orderId;
        if (s.grants.get(key)?.active !== grant.active) s.changes++;
        s.grants.set(key, grant);
        if (s.failAfterGrant) { s.failAfterGrant = false; throw new Error('simulated interruption after wallet write'); }
      },
      setSharedGrant(grant) {
        if (s.failBeforeGrant) { s.failBeforeGrant = false; throw new Error('simulated interruption before wallet write'); }
        const target = s.targets.get(grant.userId)?.find(row => row.source === grant.target.source && row.scopeId === grant.target.scopeId);
        if (grant.active && !target) return false;
        const key = grant.userId + ':' + grant.orderId;
        if (s.sharedGrants.get(key)?.active !== grant.active) s.sharedChanges++;
        s.sharedGrants.set(key, grant);
        if (s.failAfterSharedGrant) { s.failAfterSharedGrant = false; throw new Error('simulated interruption after shared wallet write'); }
        return true;
      }
    },
    onError: () => {}, ...options,
  });
  s.reopen = options => { s.api?.stop(); s.api = make(options); };
  t.after(async () => {
    s.api.stop();
    await s.api.retryRemovedCheckouts();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  s.reopen();
  s.openInbox = () => createAsaasInbox({ file: path.join(directory, 'inbox.enc'), secret: 'topup-inbox-test-fixture',
    now: () => s.now, process: notice => s.api.handleWebhook(notice) });
  s.call = async (method = 'GET', userId = 'ana', body, web = true) => {
    const res = {};
    await s.api.routes[method + endpoint]({ userId, web, body }, res);
    return res;
  };
  s.begin = (body = { packId: fixture.id }) => s.call('POST', 'ana', body);
  s.status = async () => (await s.call()).body.checkout?.status;
  s.reference = () => s.calls.find(call => call.request.pathname === '/v3/checkouts')?.body.externalReference;
  s.orders = () => JSON.parse(fs.readFileSync(file, 'utf8')).orders;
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
  assert.equal(createBuddyTopups({ cfg: null }).hasTargetReview('ana'), false);
  assert.equal(buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX: '0' }, origin), null);
  const disabled = { ...env, ASAAS_BUDDY_TOPUPS_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: '[' };
  assert.deepEqual([...buddyTopupAccounts(disabled)], ['ana', 'caio']);
  assert.deepEqual([...buddyTopupAccounts({ ...disabled, ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'ana,bad uid' })], []);
  assert.deepEqual(buddyTopupRecoveryConfig(disabled), { apiKey: env.ASAAS_SANDBOX_API_KEY, webhookToken: env.ASAAS_SANDBOX_WEBHOOK_TOKEN });
  assert.equal(buddyTopupRecoveryConfig({ ...env, ASAAS_SANDBOX_API_KEY: '$aact_prod_fixture' }), null);
  assert.equal(buddyTopupRecoveryConfig({ ...env, ASAAS_SANDBOX_WEBHOOK_TOKEN: '' }), null);
  assert.throws(() => buddyTopupConfig(env, 'http://budboost.example'));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: '' }, origin));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([fixture, fixture]) }, origin));
  assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([{ ...fixture, amountCents: '1234' }]) }, origin));
  for (const sources of [[], 'group', ['team'], ['group', 'group'], ['group', null], null]) {
    assert.throws(() => buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([{ ...fixture, sources }]) }, origin));
  }
  assert.deepEqual(buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([fixture, sharedPack]) }, origin).catalog,
    [fixture, sharedPack]);
  assert.deepEqual(buddyTopupConfig(env, origin).catalog, [fixture]);
  assert.equal(buddyTopupConfig(env, origin).returnUrl, 'https://budboost.example/#/buddy/credits');
  assert.equal(buddyTopupConfig(env, origin).pixEnabled, false);
  assert.equal(buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: 'true' }, origin).pixEnabled, false);
  assert.equal(buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' }, origin).pixEnabled, true);
  assert.equal(buddyTopupConfig({ ...disabled, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' }, origin), null);
});

test('shared catalogs reveal only eligible destinations of the buyer and reject unauthorized fields or destination keys', async t => {
  const s = setup(t, [fixture, sharedPack]);
  s.eligible.delete('ana');
  s.targets.set('ana', [groupTarget, trainerTarget]);
  assert.deepEqual(s.api.sources('ana'), ['group', 'trainer']);
  assert.deepEqual(s.api.sources('caio'), ['individual']);
  assert.deepEqual(s.api.sources('unlisted'), []);
  const { body, status } = await s.call();
  assert.equal(status, 200);
  assert.deepEqual(body.packs, []);
  const { sources, ...sharedDisplay } = sharedPack;
  assert.deepEqual(body.destinations, [
    { source: 'group', targetKey: groupTarget.targetKey, packs: [sharedDisplay] },
    { source: 'trainer', targetKey: trainerTarget.targetKey, packs: [sharedDisplay] },
  ]);
  assert.ok(!JSON.stringify(body).includes(groupTarget.scopeId));
  assert.deepEqual((await s.call('GET', 'caio')).body.packs, [fixture]);
  assert.equal((await s.call('GET', 'caio')).body.destinations, undefined);
  assert.equal((await s.call('POST', 'caio', purchase())).body.code, 'billing-target-changed');
  assert.equal((await s.call('POST', 'unlisted', purchase())).status, 404);
  assert.equal((await s.call('POST', 'ana', purchase(), false)).status, 404);
  for (const request of [
    { packId: sharedPack.id, targetKey: groupTarget.targetKey },
    { ...purchase(), source: 'individual' }, { ...purchase(), scopeId: 'another-scope' },
    { ...purchase(), amountCents: 1 }, { ...purchase(), targetKey: 'x'.repeat(129) }
  ]) assert.equal((await s.begin(request)).body.code, 'billing-target-invalid');
  assert.equal((await s.begin({ ...purchase(), targetKey: trainerTarget.targetKey })).body.code, 'billing-target-changed');
  assert.equal((await s.begin({ ...purchase(), packId: fixture.id })).body.code, 'billing-pack-invalid');
  assert.equal((await s.begin()).status, 404);
  assert.equal(s.calls.length, 0);
});

test('one shared checkout can be reused only by its buyer for the same pack and original target', async t => {
  const s = setup(t, [fixture, sharedPack]);
  s.targets.set('ana', [groupTarget, trainerTarget]);
  const started = await s.begin(purchase());
  assert.equal(started.status, 201);
  assert.deepEqual(started.body.checkout, { packId: sharedPack.id, packLabel: sharedPack.label, source: 'group', status: 'ready',
    url: `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}` });
  assert.deepEqual(started.body.destinations[0], { source: 'individual', packs: [fixture] });
  assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), true);
  assert.equal(s.api.groupLocked('caio', groupTarget.scopeId), false);
  assert.equal(s.api.groupLocked('ana', 'other-group'), false);
  assert.equal((await s.begin(purchase())).status, 200);
  assert.equal((await s.begin(purchase(trainerTarget))).body.code, 'billing-checkout-pending');
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
  assert.equal(s.calls.length, 1);
  const payload = s.calls[0].body;
  assert.ok(!JSON.stringify(payload).includes(groupTarget.scopeId));
  assert.ok(!JSON.stringify(payload).includes(groupTarget.targetKey));
  assert.deepEqual(payload.chargeTypes, ['DETACHED']);
  assert.deepEqual(payload.billingTypes, ['CREDIT_CARD']);
  assert.equal(payload.items[0].value, sharedPack.amountCents / 100);
  s.now += 23 * 60_000;
  assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), false);
  assert.equal((await s.call()).body.checkout.url, undefined);
});

test('a pack with changed price or credits cannot resume a checkout and the original grant keeps its amount', async t => {
  const s = setup(t);
  const started = await s.begin();
  assert.ok(started.body.checkout.url);
  for (const terms of [{ amountCents: 999 }, { credits: 99 }]) {
    s.reopen({ cfg: buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([{ ...fixture, ...terms }]) }, origin) });
    const { body } = await s.call();
    assert.equal(body.checkout.status, 'ready');
    assert.equal(body.checkout.url, undefined);
    assert.equal(body.canStartCheckout, false);
    assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
  }
  s.lookup.set(id, s.payment());
  assert.equal(await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_original_terms', 1), true);
  assert.equal([...s.grants.values()][0].credits, fixture.credits);
  assert.equal(s.calls.filter(call => call.request.pathname === '/v3/checkouts').length, 1);
});

test('shared credits settle idempotently in the original wallet, including re-delivery after a crash and later refunds', async t => {
  const s = setup(t, [fixture, sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  await s.begin(purchase(trainerTarget));
  s.lookup.set(id, s.payment());
  const confirmed = () => s.paymentEvent('PAYMENT_RECEIVED', 'evt_shared_paid', 1);
  s.failAfterSharedGrant = true;
  await assert.rejects(confirmed, /simulated interruption/);
  s.reopen();
  await confirmed();
  await confirmed();
  const settled = () => [...s.sharedGrants.values()][0];
  assert.deepEqual(settled(), { userId: 'ana', orderId: s.reference(), target: { source: 'trainer', scopeId: trainerTarget.scopeId },
    credits: sharedPack.credits, active: true });
  assert.equal(s.sharedChanges, 1);
  assert.equal(s.grants.size, 0);
  assert.equal(await s.status(), 'paid');
  s.targets.delete('ana');
  s.lookup.set(id, s.payment({ status: 'REFUNDED', refunds: [{ status: 'DONE', value: 7.65 }] }));
  await s.paymentEvent('PAYMENT_REFUNDED', 'evt_shared_refund', 5);
  await s.paymentEvent('PAYMENT_REFUNDED', 'evt_shared_refund', 5);
  assert.equal(settled().active, false);
  assert.equal(s.sharedChanges, 2);
  assert.equal(await s.status(), 'refunded');
});

test('a suspended top-up keeps its group available for chargeback resolution', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [groupTarget]);
  await s.begin(purchase());
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_group_received', 1);
  s.lookup.set(id, s.payment({ status: 'CHARGEBACK_REQUESTED' }));
  await s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_group_chargeback', 2);
  assert.equal(await s.status(), 'suspended');
  assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), true);
  assert.equal(s.api.groupLocked('ana', 'different-group'), false);

  s.lookup.set(id, s.payment({ status: 'REFUNDED', refunds: [{ status: 'DONE', value: 7.65 }] }));
  await s.paymentEvent('PAYMENT_REFUNDED', 'evt_group_refund', 3);
  assert.equal(await s.status(), 'refunded');
  assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), false);
});

test('losing the target during checkout hides the URL and a later verified payment remains in review without locking a replacement group', async t => {
  const s = setup(t, [sharedPack]);
  s.eligible.delete('ana');
  s.targets.set('ana', [groupTarget]);
  s.checkoutHook = async () => {
    assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), true);
    s.targets.delete('ana');
    return Response.json({ id: checkoutId });
  };
  const start = await s.begin(purchase());
  assert.equal(start.status, 409);
  assert.equal(start.body.code, 'billing-target-changed');
  const held = (await s.call()).body.checkout;
  assert.deepEqual(held, { packId: sharedPack.id, packLabel: sharedPack.label, source: 'group', status: 'ready' });
  assert.equal((await s.begin(purchase())).body.code, 'billing-target-changed');

  const replacement = { source: 'group', scopeId: 'replacement-group', targetKey: 'replacement-target' };
  s.targets.set('ana', [replacement]);
  assert.equal((await s.call()).body.checkout.url, undefined);
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_missed_target_paid', 1);
  s.reopen();
  const reviewing = (await s.call()).body;
  assert.equal(reviewing.checkout, null);
  assert.equal(reviewing.canStartCheckout, true);
  assert.deepEqual(reviewing.targetReview, { total: 1, group: 1, trainer: 0 });
  assert.equal((await s.call('GET', 'caio')).body.targetReview, undefined);
  assert.equal(s.api.hasTargetReview('ana'), true);
  assert.equal(s.api.hasTargetReview('caio'), false);
  assert.equal(s.api.hasTargetReview('someone-outside-pilot'), false);
  assert.equal(s.api.groupLocked('ana', groupTarget.scopeId), false);
  assert.equal(s.api.groupLocked('ana', replacement.scopeId), false);
  assert.equal(s.sharedGrants.size, 0);
  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  const paused = await s.call();
  assert.deepEqual(paused.body.targetReview, reviewing.targetReview);
  assert.equal(paused.body.canStartCheckout, false);
  assert.equal(s.api.hasTargetReview('ana'), true);
  assert.equal((await s.call('GET', 'caio')).status, 404);
  assert.equal((await s.call('GET', 'ana', undefined, false)).status, 404);
  s.reopen();
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_later_receipt', 2);
  assert.deepEqual((await s.call()).body.targetReview, reviewing.targetReview);
  assert.equal(s.sharedGrants.size, 0);

  const nextId = 'sandbox-checkout-replacement';
  s.checkoutHook = () => Response.json({ id: nextId });
  const next = await s.begin(purchase(replacement));
  assert.equal(next.status, 201);
  assert.match(next.body.checkout.url, new RegExp(nextId));
  assert.deepEqual(next.body.targetReview, reviewing.targetReview);
  s.reopen();
  assert.deepEqual((await s.call()).body.targetReview, reviewing.targetReview);

  s.lookupUnavailable = true;
  await assert.rejects(s.paymentEvent('PAYMENT_REFUNDED', 'evt_missed_target_refund', 3));
  assert.deepEqual((await s.call()).body.targetReview, reviewing.targetReview);
  s.lookupUnavailable = false;
  s.lookup.set(id, s.payment({ status: 'REFUNDED', refunds: [{ status: 'DONE', value: 7.65 }] }));
  await s.paymentEvent('PAYMENT_REFUNDED', 'evt_missed_target_refund', 3);
  const afterRefund = (await s.call()).body;
  assert.equal(afterRefund.targetReview, undefined);
  assert.equal(s.api.hasTargetReview('ana'), false);
  assert.equal(afterRefund.checkout.status, 'ready');
  assert.equal(afterRefund.checkout.url, next.body.checkout.url);
  const [reversed] = s.sharedGrants.values();
  assert.equal(reversed.active, false);
  assert.equal(reversed.target.scopeId, groupTarget.scopeId);
  assert.equal(s.grants.size, 0);
});

test('shows one bounded summary for multiple verified orders and clears only the resolved source', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [groupTarget, trainerTarget]);
  assert.equal((await s.begin(purchase())).status, 201);
  s.targets.set('ana', [trainerTarget]);
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_group_review', 1);

  const second = { id: 'pay_shared_review_trainer', checkoutSession: 'sandbox-checkout-review-trainer' };
  s.checkoutHook = () => Response.json({ id: second.checkoutSession });
  assert.equal((await s.begin(purchase(trainerTarget))).status, 201);
  s.targets.delete('ana');
  s.lookup.set(second.id, s.payment(second));
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_trainer_review', 2, second);
  const reviewed = (await s.call()).body;
  assert.deepEqual(reviewed.targetReview, { total: 2, group: 1, trainer: 1 });
  assert.equal(reviewed.checkout, null);
  assert.equal(reviewed.canStartCheckout, false);
  assert.deepEqual(s.api.sources('ana'), []);
  assert.equal(s.api.hasTargetReview('ana'), true);

  const previousCalls = s.calls.length;
  const originalOrders = s.orders();
  s.reopen({ cfg: null, recoveryCfg: null, provider: undefined });
  const paused = await s.call();
  assert.equal(paused.status, 200);
  assert.equal(paused.body.providerAvailable, false);
  assert.deepEqual(paused.body.targetReview, reviewed.targetReview);
  assert.equal(paused.body.checkout, null);
  assert.equal(paused.body.canStartCheckout, false);
  assert.deepEqual(paused.body.packs, []);
  assert.equal(paused.body.destinations, undefined);
  assert.equal(s.api.hasTargetReview('ana'), true);
  assert.equal(s.api.hasTargetReview('caio'), false);
  assert.equal((await s.call('GET', 'ana', undefined, false)).status, 404);
  assert.equal((await s.call('GET', 'caio')).status, 404);
  assert.equal((await s.begin(purchase(trainerTarget))).status, 404);
  assert.equal(s.calls.length, previousCalls);
  assert.deepEqual(s.orders(), originalOrders);

  s.reopen();
  s.targets.set('ana', [trainerTarget]);
  assert.equal((await s.call()).body.providerAvailable, true);
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_trainer_resolution', 3, second);
  assert.deepEqual((await s.call()).body.targetReview, { total: 1, group: 1, trainer: 0 });
  assert.equal(await s.status(), 'paid');
  assert.equal(s.sharedGrants.size, 1);
  assert.deepEqual([...s.sharedGrants.values()][0].target, { source: 'trainer', scopeId: trainerTarget.scopeId });
});

test('only the approved web account starts an avulso checkout and input cannot set its value', async t => {
  const s = setup(t);
  assert.equal((await s.call('GET', null)).status, 404);
  assert.equal((await s.call('POST', 'unlisted', { packId: fixture.id })).status, 404);
  assert.equal((await s.call('POST', 'ana', { packId: fixture.id }, false)).status, 404);
  assert.equal((await s.begin({ packId: 'fake' })).status, 400);
  assert.deepEqual((await s.call()).body, { mode: 'sandbox', providerAvailable: true, packs: [fixture], canStartCheckout: true, checkout: null });

  const started = await s.begin({ packId: fixture.id, credits: 100_000, amountCents: 1, billingTypes: ['PIX'] });
  assert.equal(started.status, 201);
  assert.deepEqual(started.body.checkout, { packId: fixture.id, packLabel: fixture.label, status: 'ready',
    url: `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}` });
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
  assert.equal((await s.begin({ packId: fixture.id, source: 'individual' })).status, 200);
  assert.equal(s.calls.length, 1);
});

test('enabling Pix later does not allow a Pix receipt on an existing card order', async t => {
  const s = setup(t);
  const original = await s.begin();
  const cfg = buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' }, origin);
  s.reopen({ cfg });
  assert.deepEqual((await s.begin()).body.checkout, original.body.checkout);
  const pix = s.payment({ billingType: 'PIX', status: 'RECEIVED' });
  s.lookup.set(id, pix);
  assert.equal(await s.paymentEvent('PAYMENT_RECEIVED', 'evt_wrong_method', 1), true);
  assert.equal(await s.status(), 'review');
  assert.equal(s.grants.size, 0);

  s.lookup.set(id, s.payment());
  assert.equal(await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_card_paid', 2), true);
  assert.equal(await s.status(), 'paid');
  assert.equal([...s.grants.values()][0].credits, fixture.credits);
  assert.equal(s.calls.filter(call => call.request.pathname === '/v3/checkouts').length, 1);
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

test('a paused Personal top-up resumes a witnessed payment without a repeated notice', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  await s.begin(purchase(trainerTarget));
  await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_pending_paid', 1));
  assert.equal(await s.status(), 'pending');
  const listCalls = () => s.calls.filter(call => call.request.pathname === '/v3/payments').length;
  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  s.list = [s.payment()];
  s.lookup.set(id, s.payment());
  await Promise.all([s.api.retryPendingCheckouts(), s.api.retryPendingCheckouts()]);
  assert.equal(await s.status(), 'paid');
  assert.deepEqual([...s.sharedGrants.values()], [{ userId: 'ana', orderId: s.reference(), credits: sharedPack.credits,
    active: true, target: { source: 'trainer', scopeId: trainerTarget.scopeId } }]);
  assert.equal(s.sharedChanges, 1);
  assert.equal(listCalls(), 2);
  await s.api.retryPendingCheckouts();
  assert.equal(listCalls(), 2);

  await s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_older_adverse_notice', 0);
  await s.checkoutEvent('CHECKOUT_PAID', 'evt_pending_paid', 1);
  await s.checkoutEvent('CHECKOUT_PAID', 'evt_pending_paid', 1);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.sharedChanges, 1);
});

test('deletion during pending checkout recovery keeps the payment for review without a late grant', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  await s.begin(purchase(trainerTarget));
  await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_initial_paid', 1));
  let waiting, release;
  const started = new Promise(resolve => { waiting = resolve; });
  s.listHook = () => {
    waiting();
    return new Promise(resolve => { release = resolve; });
  };
  s.lookup.set(id, s.payment());
  const retry = s.api.retryPendingCheckouts();
  await started;
  try {
    await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_paid_concurrent', 1));
    s.api.removeUser('ana');
    assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: sharedPack.amountCents,
      status: 'awaiting-payment', checkoutId }]);
  } finally {
    release(Response.json({ hasMore: false, data: [s.payment()] }));
  }
  await retry;
  await s.api.retryRemovedCheckouts();
  assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: sharedPack.amountCents,
    status: 'payment-review', checkoutId, paymentId: id }]);
  assert.equal(s.grants.size + s.sharedGrants.size, 0);
  assert.equal(s.calls.filter(call => call.request.pathname === '/v3/payments').length, 2);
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
  assert.deepEqual(body.checkout, { packId: fixture.id, packLabel: fixture.label, status: 'pending' });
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

test('retries a missing canonical checkout link only for a payment with matching identity and terms', async t => {
  const s = setup(t);
  await s.begin();
  for (const mismatch of [{ value: 7.64 }, { billingType: 'PIX' }, { subscription: 'sub_other' },
    { externalReference: 'different-order' }, { checkoutSession: 'wrong_checkout' }]) {
    s.lookup.set(id, s.payment({ checkoutSession: null, ...mismatch }));
    assert.equal(await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_mismatch_' + Object.keys(mismatch)[0], 1), true);
    assert.equal(s.grants.size, 0);
  }
  const receipt = () => s.paymentEvent('PAYMENT_CONFIRMED', 'evt_waiting_checkout', 2);
  s.lookup.set(id, s.payment({ checkoutSession: null }));
  await assert.rejects(receipt, /confirmation pending/);
  assert.equal(s.grants.size, 0);
  s.lookup.set(id, s.payment());
  assert.equal(await receipt(), true);
  assert.equal(await s.status(), 'paid');
  assert.equal([...s.grants.values()][0].credits, fixture.credits);

  s.lookup.set(id, s.payment({ checkoutSession: null, status: 'REFUNDED', refunds: [{ value: 7.65, status: 'DONE' }] }));
  assert.equal(await s.paymentEvent('PAYMENT_REFUNDED', 'evt_bound_refund', 3), true);
  assert.equal(await s.status(), 'refunded');
  assert.equal([...s.grants.values()][0].active, false);
});

test('does not arbitrarily select between two payments with the same checkout', async t => {
  const s = setup(t);
  await s.begin();
  s.list = [s.payment(), s.payment({ id: 'pay_sandbox_two' })];
  for (const candidate of s.list) s.lookup.set(candidate.id, candidate);
  await s.checkoutEvent('CHECKOUT_PAID', 'evt_charge_conflict', 1);
  // A single later payment event cannot settle an already known ambiguity.
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_one_of_two', 2);
  s.now += 30 * 60_000;
  assert.equal(s.grants.size, 0);
  assert.equal(await s.status(), 'review');
  assert.equal((await s.call()).body.canStartCheckout, false);
  assert.equal((await s.begin()).body.code, 'billing-checkout-pending');
});

test('checkout reconciliation excludes incompatible details after checking every distinct listed payment', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [groupTarget]);
  assert.equal((await s.begin(purchase())).status, 201);
  const confirmed = s.payment({ externalReference: s.reference() });
  const details = [confirmed,
    s.payment({ id: 'pay_other_value', value: 7.60 }),
    s.payment({ id: 'pay_other_order', externalReference: 'unrelated-order' }),
    s.payment({ id: 'pay_other_method', billingType: 'PIX' }),
    s.payment({ id: 'pay_other_mode', subscription: 'another_subscription' })];
  s.list = [confirmed, { ...confirmed }, ...details.slice(1).map(row => s.payment({ id: row.id }))];
  for (const candidate of details) s.lookup.set(candidate.id, candidate);
  const notice = () => s.checkoutEvent('CHECKOUT_PAID', 'evt_one_real_charge', 1);
  assert.equal(await notice(), true);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.orders()[0].paymentId, id);
  assert.equal(s.orders()[0].paymentConflict, undefined);
  assert.deepEqual(s.calls.filter(call => call.request.pathname.startsWith('/v3/payments/')).map(call => call.request.pathname),
    details.map(({ id }) => '/v3/payments/' + id));
  assert.deepEqual([...s.sharedGrants.values()].map(grant => [grant.target.scopeId, grant.credits]), [[groupTarget.scopeId, sharedPack.credits]]);

  s.reopen({ cfg: null });
  assert.equal(await notice(), true);
  assert.equal(s.sharedChanges, 1);
});

test('an additional incomplete payment keeps the original notice retryable until the candidate can be excluded', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  const confirmed = s.payment({ externalReference: s.reference() });
  const incomplete = s.payment({ id: 'pay_incomplete', value: null, billingType: null });
  s.list = [confirmed, incomplete];
  s.lookup.set(id, confirmed);
  const notice = () => s.checkoutEvent('CHECKOUT_PAID', 'evt_incomplete_second_charge', 1);
  await assert.rejects(notice(), /confirmation pending/);
  assert.equal(await s.status(), 'pending');
  assert.equal(s.orders()[0].paymentConflict, undefined);
  assert.equal(s.grants.size, 0);

  s.list = [confirmed];
  s.reopen({ cfg: null });
  await assert.rejects(notice(), /confirmation pending/);
  assert.equal(s.grants.size, 0);
  s.lookup.set(incomplete.id, { ...incomplete, value: 7.60, billingType: 'CREDIT_CARD' });
  assert.equal(await notice(), true);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
});

test('a list with only contradictory charges can be reviewed without blocking a later matching receipt', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  s.list = [s.payment({ id: 'pay_wrong_amount', value: 7.60 }), s.payment({ id: 'pay_other_order', externalReference: 'not-this-order' })];
  for (const candidate of s.list) s.lookup.set(candidate.id, candidate);
  await s.checkoutEvent('CHECKOUT_PAID', 'evt_wrong_charges', 1);
  assert.equal(await s.status(), 'review');
  assert.equal(s.orders()[0].paymentConflict, undefined);
  assert.equal(s.grants.size, 0);

  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_real_receipt', 2);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
});

for (const target of [null, groupTarget, trainerTarget]) {
  test(`the first ${target?.source ?? 'individual'} credit checks stale summary rows in either notification order`, async t => {
    for (const first of ['checkout', 'payment']) await t.test(first, async t => {
      const s = setup(t, [fixture, sharedPack]);
      if (target) s.targets.set('ana', [target]);
      assert.equal((await s.begin(target ? purchase(target) : undefined)).status, 201);
      const paid = s.payment({ externalReference: s.reference() });
      const second = { ...paid, id: 'pay_second_confirmed' };
      s.list = first === 'checkout' ? [paid, { ...second, status: 'PENDING' }] : [{ ...second, status: 'PENDING' }];
      s.lookup.set(id, paid);
      s.lookup.set(second.id, second);
      const checkout = () => s.checkoutEvent('CHECKOUT_PAID', 'evt_checkout_conflict', 2);
      const receipt = () => s.paymentEvent('PAYMENT_RECEIVED', 'evt_receipt_conflict', 1, { externalReference: s.reference() });
      await (first === 'checkout' ? checkout() : receipt());
      assert.ok(s.calls.some(call => call.request.pathname === '/v3/payments/' + second.id));
      assert.equal(s.orders()[0].paymentConflict, true);
      assert.equal(s.orders()[0].paymentId, undefined);
      assert.equal(s.grants.size + s.sharedGrants.size, 0);

      s.reopen({ cfg: null });
      s.list = [paid];
      s.lookup.delete(second.id);
      await (first === 'checkout' ? receipt() : checkout());
      assert.equal(await s.status(), 'review');
      assert.equal(s.orders()[0].paymentConflict, true);
      assert.equal(s.grants.size + s.sharedGrants.size, 0);
    });
  });
}

test('a direct receipt survives listing unavailability and still participates in the first decision after restart', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  const paid = s.payment({ externalReference: s.reference() });
  s.lookup.set(id, paid);
  s.listHook = () => new Response(null, { status: 503 });
  await assert.rejects(s.paymentEvent('PAYMENT_RECEIVED', 'evt_wait_for_the_list', 1), /Asaas/);
  assert.equal(s.grants.size, 0);
  assert.equal(await s.status(), 'pending');

  const second = { ...paid, id: 'pay_listed_later' };
  s.listHook = null;
  s.list = [second];
  s.lookup.set(second.id, second);
  s.reopen({ cfg: null });
  await s.api.retryPendingCheckouts();
  assert.equal(await s.status(), 'review');
  assert.equal(s.orders()[0].paymentConflict, true);
  assert.equal(s.grants.size, 0);
});

test('the first direct receipt with incomplete terms resumes after restart and funds only the original destination', async t => {
  for (const [target, field] of [[null, 'value'], [groupTarget, 'value'], [trainerTarget, 'billingType']]) {
    await t.test(target?.source ?? 'individual', async t => {
      const s = setup(t, [fixture, sharedPack]);
      if (target) s.targets.set('ana', [target]);
      assert.equal((await s.begin(target ? purchase(target) : undefined)).status, 201);
      const paid = s.payment({ status: 'RECEIVED', externalReference: s.reference() });
      const receipt = normalizeAsaasWebhook({ event: 'PAYMENT_RECEIVED', id: 'receipt_incomplete_terms', dateCreated: at(1), payment: paid });
      const incomplete = { ...paid, [field]: null };
      s.lookup.set(id, incomplete);
      const inbox = s.openInbox();
      assert.equal(inbox.accept(receipt), true);
      assert.equal(await inbox.run(), 1);
      assert.equal(await s.status(), 'pending');
      assert.equal(s.orders()[0].paymentId, undefined);
      assert.equal(s.orders()[0].observedAt, undefined);
      assert.equal(s.grants.size + s.sharedGrants.size, 0);

      s.reopen({ cfg: null });
      s.lookup.set(id, paid);
      s.now += 5_000;
      const recovered = s.openInbox();
      assert.equal(await recovered.run(), 1);
      assert.equal(await s.status(), 'paid');
      const shared = target ? { target: { source: target.source, scopeId: target.scopeId } } : {};
      assert.deepEqual([...s.grants.values(), ...s.sharedGrants.values()], [
        { userId: 'ana', orderId: s.reference(), credits: fixture.credits, active: true, ...shared },
      ]);
      assert.equal(recovered.accept(receipt), false);
      assert.equal(await recovered.run(), 0);
      assert.equal(s.changes + s.sharedChanges, 1);
      assert.equal(s.calls.filter(call => call.method === 'POST').length, 1);
    });
  }
});

test('changing lists cannot keep adding unverified candidates to the same order', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  const notice = () => s.checkoutEvent('CHECKOUT_PAID', 'evt_check_varied_list', 1);
  s.list = Array.from({ length: 10 }, (_, i) => s.payment({ id: 'pay_first_' + i, status: 'PENDING' }));
  await assert.rejects(notice(), /confirmation pending/);
  s.list = Array.from({ length: 10 }, (_, i) => s.payment({ id: 'pay_later_' + i, status: 'PENDING' }));
  await assert.rejects(notice(), /confirmation pending/);
  assert.equal(s.orders()[0].firstPaymentCandidates.length, 10);
  assert.equal(s.orders()[0].firstPaymentCandidatesBlocked, true);
  assert.equal(s.orders()[0].paymentConflict, undefined);

  s.reopen({ cfg: null });
  const paid = s.payment();
  s.list = [paid];
  s.lookup.set(id, paid);
  await assert.rejects(s.paymentEvent('PAYMENT_RECEIVED', 'evt_narrowed_list', 2), /confirmation pending/);
  assert.equal((await s.call()).body.canStartCheckout, false);
  assert.equal(s.grants.size, 0);
});

test('a chargeback before any credit binds the charge without approving first activation after restart', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  assert.equal((await s.begin(purchase(trainerTarget))).status, 201);
  const paid = s.payment();
  s.lookup.set(id, { ...paid, status: 'CHARGEBACK_REQUESTED' });
  await s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_hold_before_credit', 4);
  assert.equal(s.orders()[0].paymentId, id);
  assert.equal(s.orders()[0].needsFirstCreditProof, true);
  assert.equal([...s.sharedGrants.values()][0].active, false);

  const second = { ...paid, id: 'pay_competing_after_hold' };
  s.lookup.set(id, paid);
  s.lookup.set(second.id, second);
  s.list = [paid, second];
  s.reopen({ cfg: null });
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_before_hold', 3);
  assert.equal(await s.status(), 'suspended');
  await s.paymentEvent('PAYMENT_RESTORED', 'evt_after_hold', 5);
  assert.equal(await s.status(), 'review');
  assert.equal(s.orders()[0].paymentConflict, true);
  assert.equal([...s.sharedGrants.values()][0].active, false);
});

test('the selected first credit is recovered after restart without re-evaluating a changing checkout list', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  const paid = s.payment();
  s.lookup.set(id, paid);
  s.failBeforeGrant = true;
  await assert.rejects(s.paymentEvent('PAYMENT_RECEIVED', 'evt_interrupted_before_wallet', 1), /before wallet write/);
  assert.equal(s.orders()[0].paymentId, id);
  assert.ok(s.orders()[0].firstCreditPending);
  assert.equal(s.grants.size, 0);

  s.reopen({ cfg: null });
  const second = { ...paid, id: 'pay_after_first_decision' };
  s.list = [paid, second];
  s.lookup.set(second.id, second);
  const prior = s.calls.length;
  await s.api.retryPendingCheckouts();
  assert.deepEqual(s.calls.slice(prior).map(call => call.request.pathname), ['/v3/payments/' + id]);
  assert.equal(s.orders()[0].firstCreditPending, undefined);
  assert.equal(await s.status(), 'paid');
  assert.equal(s.changes, 1);
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_interrupted_before_wallet', 1);
  assert.equal(s.changes, 1);
});

test('retries the verified first restoration after a chargeback interrupted before credit', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  assert.equal((await s.begin(purchase(trainerTarget))).status, 201);
  const paid = s.payment();
  s.lookup.set(id, { ...paid, status: 'CHARGEBACK_REQUESTED' });
  await s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', 'evt_first_hold', 4);
  s.lookup.set(id, paid);
  s.failBeforeGrant = true;
  await assert.rejects(s.paymentEvent('PAYMENT_RESTORED', 'evt_verified_restoration', 5), /before wallet write/);
  assert.equal(s.orders()[0].needsFirstCreditProof, undefined);
  assert.equal(await s.status(), 'suspended');
  assert.equal([...s.sharedGrants.values()][0].active, false);

  s.reopen({ cfg: null });
  await s.api.retryPendingCheckouts();
  assert.equal(await s.status(), 'paid');
  assert.equal(s.orders()[0].firstCreditPending, undefined);
  assert.equal([...s.sharedGrants.values()][0].active, true);
  assert.equal(s.sharedChanges, 2);
});

for (const [type, canonical, lagging, expected] of [
  ['PAYMENT_REFUNDED', 'REFUNDED', false, 'refunded'],
  ['PAYMENT_REFUNDED', 'REFUNDED', true, 'suspended'],
  ['PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED', false, 'suspended'],
  ['PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED', true, 'suspended'],
]) {
  test(`${type} supersedes a pending first credit with ${lagging ? 'lagging' : 'confirmed'} provider state`, async t => {
    const s = setup(t);
    assert.equal((await s.begin()).status, 201);
    const paid = s.payment();
    s.lookup.set(id, paid);
    s.failAfterGrant = true;
    await assert.rejects(s.paymentEvent('PAYMENT_RECEIVED', 'evt_credited_interrupted', 1), /after wallet write/);
    assert.ok(s.orders()[0].firstCreditPending);
    assert.equal([...s.grants.values()][0].active, true);

    const negative = () => s.paymentEvent(type, 'evt_negative_interrupt', 3);
    s.lookup.set(id, { ...paid, status: lagging ? 'CONFIRMED' : canonical });
    s.failBeforeGrant = true;
    await assert.rejects(negative(), /before wallet write/);
    assert.equal(s.orders()[0].firstCreditPending, undefined);
    assert.equal(s.orders()[0].firstDebitPending, true);
    assert.equal(await s.status(), expected);

    s.reopen({ cfg: null, recoveryCfg: null, provider: undefined });
    const prior = s.calls.length;
    await s.api.retryPendingCheckouts();
    assert.equal(s.calls.length, prior);
    assert.equal(s.orders()[0].firstDebitPending, undefined);
    assert.equal([...s.grants.values()][0].active, false);
    s.reopen({ cfg: null });
    s.lookup.set(id, paid);
    await s.paymentEvent('PAYMENT_RECEIVED', 'evt_credited_interrupted', 1);
    await s.paymentEvent('PAYMENT_RECEIVED', 'evt_equal_adverse_time', 3);
    assert.equal(await s.status(), expected);
    assert.equal(s.changes, 2);

    if (lagging) {
      await assert.rejects(negative(), /confirmation pending/);
      s.lookup.set(id, { ...paid, status: canonical });
      assert.equal(await negative(), true);
      assert.equal(await s.status(), canonical === 'REFUNDED' ? 'refunded' : 'suspended');
      assert.equal(s.changes, 2);
    }
    if (canonical === 'CHARGEBACK_REQUESTED') {
      s.lookup.set(id, paid);
      await s.paymentEvent('PAYMENT_RESTORED', 'evt_new_restoration', 5);
      assert.equal(await s.status(), 'paid');
      assert.equal(s.changes, 3);
    }
  });
}

test('a malformed checkout in the detailed payment cannot restore a suspended shared lot', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [groupTarget]);
  assert.equal((await s.begin(purchase())).status, 201);
  const paid = s.payment({ externalReference: s.reference() });
  s.lookup.set(id, paid);
  await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_first', 1);
  s.lookup.set(id, { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL', checkoutSession: 'invalid/checkout' });
  await s.paymentEvent('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'evt_held', 2);
  assert.equal([...s.sharedGrants.values()][0].active, false);

  s.lookup.set(id, { ...paid, status: 'RECEIVED', checkoutSession: 'invalid/checkout' });
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_bad_restoration', 3);
  assert.equal([...s.sharedGrants.values()][0].active, false);
  assert.equal(await s.status(), 'suspended');
  s.lookup.set(id, { ...paid, status: 'RECEIVED', checkoutSession: null });
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_valid_restoration', 4);
  assert.equal([...s.sharedGrants.values()][0].active, true);
  assert.equal(await s.status(), 'paid');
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

for (const { target, event, providerStatus } of [
  { event: 'PAYMENT_CHARGEBACK_REQUESTED', providerStatus: 'CHARGEBACK_REQUESTED' },
  { target: groupTarget, event: 'PAYMENT_REFUND_IN_PROGRESS', providerStatus: 'REFUND_IN_PROGRESS' },
]) {
  test(`${event} holds the original grant when lookup fails, including during a paused restart`, async t => {
    const s = setup(t, [fixture, sharedPack]);
    const wallet = target ? s.sharedGrants : s.grants;
    const changes = () => target ? s.sharedChanges : s.changes;
    if (target) s.targets.set('ana', [target]);
    assert.equal((await s.begin(target ? purchase(target) : undefined)).status, 201);
    s.lookup.set(id, s.payment());
    await s.paymentEvent('PAYMENT_RECEIVED', 'evt_initial_receipt', 1);
    const original = [...wallet.values()][0];
    assert.equal(original.active, true);

    s.lookupUnavailable = true;
    await assert.rejects(s.paymentEvent(event, 'evt_other_checkout', 2, { checkoutSession: 'another_checkout' }));
    await assert.rejects(s.paymentEvent(event, 'evt_other_reference', 2, { externalReference: 'another_order' }));
    assert.equal(await s.status(), 'paid');
    assert.deepEqual([...wallet.values()], [original]);
    const reversal = () => s.paymentEvent(event, 'evt_pending_reversal', 4);
    await assert.rejects(reversal(), /confirmation pending/);
    assert.equal(await s.status(), 'suspended');
    assert.deepEqual([...wallet.values()], [{ ...original, active: false }]);
    assert.equal(changes(), 2);

    s.reopen({ cfg: null });
    s.lookupUnavailable = false;
    await s.paymentEvent('PAYMENT_RECEIVED', 'evt_stale_receipt', 3);
    assert.equal(await s.status(), 'suspended');
    assert.equal([...wallet.values()][0].active, false);
    s.lookup.set(id, s.payment({ status: providerStatus }));
    await reversal();
    await reversal();
    assert.equal(changes(), 2);

    s.lookup.set(id, s.payment({ status: 'RECEIVED' }));
    await s.paymentEvent('PAYMENT_RESTORED', 'evt_restored_receipt', 6);
    s.lookupUnavailable = true;
    await s.paymentEvent(event, 'evt_delayed_adversity', 5);
    assert.equal(await s.status(), 'paid');
    assert.deepEqual([...wallet.values()], [original]);
    assert.equal(changes(), 3);
  });
}

test('a pending provider response holds only a verified grant with matching terms', async t => {
  const s = setup(t);
  await s.begin();
  const event = (id, min) => s.paymentEvent('PAYMENT_CHARGEBACK_REQUESTED', id, min);
  s.lookup.set(id, s.payment({ status: 'PENDING' }));
  await assert.rejects(event('evt_initial_pending', 1), /confirmation pending/);
  assert.equal(s.orders()[0].paymentId, undefined);
  assert.equal(s.grants.size, 0);

  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_verified_receipt', 2);
  const original = [...s.grants.values()][0];
  assert.equal(original.active, true);
  s.lookup.set(id, s.payment({ status: 'PENDING', value: 7 }));
  await event('evt_mismatched_amount', 3);
  assert.equal(await s.status(), 'paid');
  assert.deepEqual([...s.grants.values()], [original]);

  s.lookup.set(id, s.payment({ status: 'PENDING' }));
  await assert.rejects(event('evt_verified_pending', 4), /confirmation pending/);
  assert.equal(await s.status(), 'suspended');
  assert.deepEqual([...s.grants.values()], [{ ...original, active: false }]);

  s.lookup.set(id, s.payment({ status: 'RECEIVED' }));
  await s.paymentEvent('PAYMENT_RESTORED', 'evt_newer_restoration', 6);
  s.lookup.set(id, s.payment({ status: 'PENDING' }));
  await event('evt_older_pending', 5);
  assert.equal(await s.status(), 'paid');
  assert.deepEqual([...s.grants.values()], [original]);
  assert.equal(s.changes, 3);
});

for (const source of ['individual', 'group']) {
  test(`the inbox protects the first ${source} top-up when an older receipt follows a chargeback`, async t => {
    const s = setup(t, [fixture, sharedPack]);
    const shared = source === 'group';
    const wallet = shared ? s.sharedGrants : s.grants;
    if (shared) s.targets.set('ana', [groupTarget]);
    assert.equal((await s.begin(shared ? purchase() : undefined)).status, 201);
    const paid = s.payment({ externalReference: s.reference() });
    s.lookup.set(id, paid);
    const notice = (event, eventId, min) => normalizeAsaasWebhook({ event, id: eventId, dateCreated: at(min), payment: paid });
    let inbox = s.openInbox();
    inbox.accept(notice('PAYMENT_CHARGEBACK_REQUESTED', 'evt_newer_chargeback', 3));
    inbox.accept(notice('PAYMENT_CONFIRMED', 'evt_older_receipt', 2));
    assert.equal(await inbox.run(), 2);
    assert.equal(await s.status(), 'suspended');
    assert.equal(s.orders()[0].paymentId, id);
    assert.equal([...wallet.values()][0].active, false);

    s.reopen({ cfg: null });
    inbox = s.openInbox();
    assert.equal(await inbox.run(), 0);
    assert.equal(await s.status(), 'suspended');
    s.now += 5_000;
    s.lookup.set(id, { ...paid, status: 'CHARGEBACK_REQUESTED' });
    assert.equal(await inbox.run(), 1);
    assert.equal([...wallet.values()][0].active, false);

    s.lookup.set(id, paid);
    assert.equal(inbox.accept(notice('PAYMENT_RESTORED', 'evt_latest_restoration', 4)), true);
    assert.equal(await inbox.run(), 1);
    assert.equal(await s.status(), 'paid');
    assert.equal(wallet.size, 1);
    assert.equal([...wallet.values()][0].active, true);
    assert.equal([...wallet.values()][0].credits, fixture.credits);
    assert.equal(shared ? s.sharedChanges : s.changes, 2);
  });
}

test('only a newer compatible receipt waits for restoration and a final refund settles the pending notice', async t => {
  const s = setup(t);
  await s.begin();
  const paid = s.payment({ externalReference: s.reference() });
  const held = { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL' };
  const notice = (type, eventId, min, payment = paid) => normalizeAsaasWebhook({
    event: type, id: eventId, dateCreated: at(min), payment,
  });
  let inbox = s.openInbox();
  s.lookup.set(id, paid);
  inbox.accept(notice('PAYMENT_CONFIRMED', 'initial', 1));
  await inbox.run();
  s.lookup.set(id, held);
  inbox.accept(notice('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'hold', 3, held));
  await inbox.run();
  assert.equal(await s.status(), 'suspended');
  const { observedAt } = s.orders()[0];

  inbox.accept(notice('PAYMENT_RECEIVED', 'older-receipt', 2));
  inbox.accept(notice('PAYMENT_RECEIVED', 'other-checkout', 5, { ...paid, checkoutSession: 'different_checkout' }));
  assert.equal(await inbox.run(), 2);
  assert.equal(s.orders()[0].observedAt, observedAt);
  s.now += 5_000;
  assert.equal(await inbox.run(), 0);

  const restore = notice('PAYMENT_RECEIVED', 'valid-receipt', 4);
  assert.equal(inbox.accept(restore), true);
  assert.equal(await inbox.run(), 1);
  assert.equal(s.orders()[0].observedAt, observedAt);
  assert.equal([...s.grants.values()][0].active, false);
  const refunded = { ...paid, status: 'REFUNDED', refunds: [{ value: fixture.amountCents / 100, status: 'DONE' }] };
  s.lookup.set(id, refunded);
  inbox.accept(notice('PAYMENT_REFUNDED', 'final-refund', 6, refunded));
  assert.equal(await inbox.run(), 1);
  assert.equal(await s.status(), 'refunded');

  s.reopen({ cfg: null });
  inbox = s.openInbox();
  s.lookup.set(id, paid);
  s.now += 5_000;
  assert.equal(await inbox.run(), 1);
  assert.equal(await s.status(), 'refunded');
  assert.equal([...s.grants.values()][0].active, false);
  assert.equal(inbox.accept(restore), false);
  assert.equal(await inbox.run(), 0);
});

test('the shared inbox retries restoration of the original lot while the verified payment is missing its amount', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [groupTarget]);
  assert.equal((await s.begin(purchase())).status, 201);
  const paid = s.payment({ status: 'RECEIVED', externalReference: s.reference() });
  const held = { ...paid, status: 'AWAITING_CHARGEBACK_REVERSAL' };
  const notice = (event, eventId, minute, payment) => normalizeAsaasWebhook({ event, id: eventId, dateCreated: at(minute), payment });
  const inbox = s.openInbox();
  s.lookup.set(id, paid);
  inbox.accept(notice('PAYMENT_RECEIVED', 'original_credit', 1, paid));
  assert.equal(await inbox.run(), 1);
  const first = [...s.sharedGrants.values()][0];
  assert.equal(first.active, true);
  s.lookup.set(id, held);
  inbox.accept(notice('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'shared_hold', 2, held));
  assert.equal(await inbox.run(), 1);
  assert.equal(await s.status(), 'suspended');

  s.lookup.set(id, { ...paid, value: null });
  const restore = notice('PAYMENT_RECEIVED', 'restoration_incomplete_terms', 4, paid);
  inbox.accept(notice('PAYMENT_RECEIVED', 'receipt_other_reference', 3, { ...paid, externalReference: 'wrong-order' }));
  inbox.accept(restore);
  assert.equal(await inbox.run(), 2);
  assert.deepEqual([...s.sharedGrants.values()], [{ ...first, active: false }]);

  s.reopen({ cfg: null });
  s.lookup.set(id, paid);
  s.now += 5_000;
  const recovered = s.openInbox();
  assert.equal(await recovered.run(), 1);
  assert.equal(await s.status(), 'paid');
  assert.deepEqual([...s.sharedGrants.values()], [first]);
  assert.equal(s.sharedChanges, 3);
  assert.equal(recovered.accept(restore), false);
  assert.equal(await recovered.run(), 0);
});

test('a conflicting refund notice cannot withhold a known lot with either an available or unavailable lookup', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  const paid = s.payment({ status: 'RECEIVED', externalReference: s.reference() });
  const notice = (event, eventId, minute, payment) => normalizeAsaasWebhook({ event, id: eventId, dateCreated: at(minute), payment });
  const inbox = s.openInbox();
  s.lookup.set(id, paid);
  inbox.accept(notice('PAYMENT_RECEIVED', 'first_credit', 1, paid));
  assert.equal(await inbox.run(), 1);
  const original = [...s.grants.values()][0];

  inbox.accept(notice('PAYMENT_REFUNDED', 'refund_other_checkout', 2, { ...paid, checkoutSession: 'another-checkout' }));
  assert.equal(await inbox.run(), 1);
  assert.equal(await s.status(), 'paid');
  s.lookupUnavailable = true;
  inbox.accept(notice('PAYMENT_REFUNDED', 'refund_other_reference', 3, { ...paid, externalReference: 'another-order' }));
  assert.equal(await inbox.run(), 1);
  assert.deepEqual([...s.grants.values()], [original]);

  s.reopen({ cfg: null });
  s.lookupUnavailable = false;
  s.now += 5_000;
  const recovered = s.openInbox();
  assert.equal(await recovered.run(), 1);
  assert.deepEqual([...s.grants.values()], [original]);

  const refunded = { ...paid, status: 'REFUNDED', refunds: [{ value: fixture.amountCents / 100, status: 'DONE' }] };
  recovered.accept(notice('PAYMENT_REFUNDED', 'refund_original_order', 4, refunded));
  assert.equal(await recovered.run(), 1);
  assert.equal(await s.status(), 'suspended');
  s.lookup.set(id, refunded);
  s.now += 5_000;
  assert.equal(await recovered.run(), 1);
  assert.equal(await s.status(), 'refunded');
  assert.deepEqual([...s.grants.values()], [{ ...original, active: false }]);
  assert.equal(s.changes, 2);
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

test('a create timeout resumes only a matching active checkout within the original payment window', async t => {
  const s = setup(t);
  s.checkoutHook = () => { throw new Error('simulated network timeout after creation'); };
  assert.equal((await s.begin()).status, 503);
  assert.equal((await s.begin()).status, 409);

  for (const [name, overrides] of [['reference', { externalReference: 'different-order' }],
    ['checkout-type', { chargeTypes: ['RECURRENT'] }], ['state', { status: 'PAID' }]]) {
    await s.checkoutEvent('CHECKOUT_CREATED', 'evt_invalid_' + name, 1, { status: 'ACTIVE', ...overrides });
    assert.equal((await s.call()).body.checkout.url, undefined);
  }

  const notice = () => s.checkoutEvent('CHECKOUT_CREATED', 'evt_verified_active', 2, { status: 'ACTIVE' });
  assert.equal(await notice(), true);
  s.reopen();
  assert.equal(await notice(), true);
  const resumed = await s.begin();
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.body.checkout, { packId: fixture.id, packLabel: fixture.label, status: 'ready',
    url: `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}` });
  assert.equal(s.calls.filter(call => call.request.pathname === '/v3/checkouts').length, 1);
  assert.equal(s.grants.size, 0);
});

test('a late active notice cannot reopen a cancelled or expired checkout after a create timeout', async t => {
  for (const exit of ['cancelled', 'elapsed']) {
    await t.test(exit, async t => {
      const s = setup(t);
      s.checkoutHook = () => { throw new Error('simulated network timeout after creation'); };
      assert.equal((await s.begin()).status, 503);
      if (exit === 'cancelled') await s.checkoutEvent('CHECKOUT_CANCELED', 'evt_cancelled_checkout', 1, { status: 'CANCELED' });
      else s.now += 23 * 60_000;

      await s.checkoutEvent('CHECKOUT_CREATED', 'evt_late_active', 2, { status: 'ACTIVE' });
      const { checkout, canStartCheckout } = (await s.call()).body;
      assert.equal(checkout.status, exit === 'cancelled' ? 'cancelled' : 'reconciling');
      assert.equal(checkout.url, undefined);
      assert.equal(canStartCheckout, true);
      assert.equal(s.grants.size, 0);
    });
  }
});

test('a payment can settle a create timeout only when the lookup proves the original reference', async t => {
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

test('a checkout returned after account removal is closed without restoring its owner, target or URL', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('ana', [trainerTarget]);
  s.checkoutHook = () => {
    s.api.removeUser('ana');
    assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: sharedPack.amountCents, status: 'closing' }]);
    return Response.json({ id: checkoutId });
  };
  s.cancelHook = id => Response.json({ id, status: 'CANCELED', externalReference: s.reference() });
  assert.equal((await s.begin(purchase(trainerTarget))).status, 404);
  await s.api.retryRemovedCheckouts();
  assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: sharedPack.amountCents,
    status: 'cancelled', checkoutId }]);
  assert.equal(s.calls.filter(call => call.request.pathname.endsWith('/cancel')).length, 1);

  // A successful cancellation observation cannot swallow a canonically confirmed late charge.
  s.list = [s.payment()];
  s.lookup.set(id, s.payment());
  const checkoutPaid = () => s.checkoutEvent('CHECKOUT_PAID', 'evt_removed_checkout_paid', 2);
  assert.equal(await checkoutPaid(), true);
  assert.equal(await checkoutPaid(), true);
  const paymentConfirmed = () => s.paymentEvent('PAYMENT_CONFIRMED', 'evt_removed_payment_confirmed', 3);
  assert.equal(await paymentConfirmed(), true);
  s.reopen();
  assert.equal(await paymentConfirmed(), true);
  assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: sharedPack.amountCents,
    status: 'payment-review', checkoutId, paymentId: id }]);
  assert.equal(s.calls.filter(call => call.request.pathname.includes('/payments')).length, 3);
  assert.equal(s.grants.size + s.sharedGrants.size, 0);
});

test('a disabled pilot erases the link locally without credentials, then resumes only witnessed closures', async t => {
  const s = setup(t);
  assert.equal((await s.begin()).status, 201);
  s.reopen({ cfg: null, recoveryCfg: null, provider: undefined });
  assert.equal((await s.call()).body.providerAvailable, false);
  s.api.removeUser('ana');
  await s.api.retryRemovedCheckouts();
  assert.equal((await s.call()).status, 404);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: fixture.amountCents,
    status: 'closing', checkoutId }]);
  await assert.rejects(s.checkoutEvent('CHECKOUT_PAID', 'evt_no_credentials', 1), /confirmation pending/i);

  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  assert.equal((await s.call()).status, 404);
  assert.equal((await s.begin()).status, 404);
  assert.deepEqual(s.api.sources('ana'), []);
  s.cancelHook = () => Response.json({ id: 'another-checkout', status: 'CANCELED' });
  await s.api.retryRemovedCheckouts();
  assert.equal(s.orders()[0].status, 'closing');
  s.cancelHook = () => new Response(null, { status: 404 });
  await s.api.retryRemovedCheckouts();
  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  assert.equal(s.orders()[0].status, 'closing');

  // The POST can say PAID before the canonical charge is available. Keep it retryable after restart.
  s.cancelHook = checkout => Response.json({ id: checkout, status: 'PAID' });
  await s.api.retryRemovedCheckouts();
  assert.equal(s.orders()[0].status, 'awaiting-payment');
  s.lookup.set(id, s.payment({ value: 1, externalReference: 'other-order' }));
  assert.equal(await s.paymentEvent('PAYMENT_CONFIRMED', 'evt_wrong_reference', 1), true);
  assert.equal(s.orders()[0].paymentId, undefined);
  s.lookup.set(id, s.payment());
  s.list = [s.payment()];
  await s.api.retryRemovedCheckouts();
  assert.equal(s.orders()[0].status, 'payment-review');
  assert.equal(s.orders()[0].paymentId, id);
  assert.equal(s.grants.size + s.sharedGrants.size, 0);
});

test('after a create timeout only a matching webhook can bind the removed checkout', async t => {
  const s = setup(t);
  s.checkoutHook = () => new Response(null, { status: 503 });
  assert.equal((await s.begin()).status, 503);
  s.api.removeUser('ana');
  s.reopen();
  await s.api.retryRemovedCheckouts();
  assert.equal(s.calls.length, 1);
  assert.equal(s.orders()[0].checkoutId, undefined);
  assert.equal(await s.checkoutEvent('CHECKOUT_CREATED', 'evt_missing_reference', 1, { status: 'ACTIVE', externalReference: null }), false);
  assert.equal(s.calls.length, 1);
  assert.equal(await s.checkoutEvent('CHECKOUT_CREATED', 'evt_valid_reference', 1, { status: 'ACTIVE' }), true);
  await s.api.retryRemovedCheckouts();
  assert.equal(s.orders()[0].checkoutId, checkoutId);
  assert.equal(s.orders()[0].status, 'closing');
  s.reopen();
  assert.equal(await s.checkoutEvent('CHECKOUT_EXPIRED', 'evt_checkout_expired', 2, { status: 'EXPIRED' }), true);
  assert.equal(s.orders()[0].status, 'expired');
  assert.equal(await s.checkoutEvent('CHECKOUT_CREATED', 'evt_started_late', 3, { status: 'ACTIVE' }), true);
  assert.equal(s.orders()[0].status, 'expired');
});

test('an account deletion leaves only the Pix checkout proof needed to reconcile a late receipt and refund', async t => {
  const s = setup(t);
  const cfg = buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' }, origin);
  s.reopen({ cfg });
  assert.equal((await s.begin()).status, 201);
  s.api.removeUser('ana');
  await s.api.retryRemovedCheckouts();
  assert.deepEqual(s.orders(), [{ id: s.reference(), removed: true, amountCents: fixture.amountCents,
    billingTypes: ['CREDIT_CARD', 'PIX'], status: 'closing', checkoutId }]);

  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  assert.equal((await s.call()).status, 404);
  const paid = s.payment({ billingType: 'PIX', status: 'RECEIVED' });
  s.lookup.set(id, paid);
  s.list = [paid];
  assert.equal(await s.checkoutEvent('CHECKOUT_PAID', 'evt_removed_pix_checkout_paid', 1), true);
  assert.equal(s.orders()[0].paymentId, id);
  assert.equal(s.orders()[0].status, 'payment-review');
  s.lookup.set(id, { ...paid, status: 'REFUNDED' });
  assert.equal(await s.paymentEvent('PAYMENT_REFUNDED', 'evt_removed_pix_refunded', 2), true);
  assert.equal(s.orders()[0].status, 'refunded');
  assert.equal(s.grants.size + s.sharedGrants.size, 0);
});

test('an integral Pix refund after account deletion waits for the provider to finish a previous partial refund', async t => {
  const s = setup(t);
  s.reopen({ cfg: buddyTopupConfig({ ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' }, origin) });
  assert.equal((await s.begin()).status, 201);
  s.api.removeUser('ana');
  await s.api.retryRemovedCheckouts();
  const paid = s.payment({ billingType: 'PIX', status: 'RECEIVED', externalReference: s.reference() });
  s.lookup.set(id, paid);
  s.list = [paid];
  assert.equal(await s.checkoutEvent('CHECKOUT_PAID', 'evt_pix_paid_after_delete', 1), true);
  const order = s.orders()[0];
  assert.equal(order.status, 'payment-review');
  assert.equal(order.paymentId, id);

  const partial = { ...paid, status: 'PARTIALLY_REFUNDED', refunds: [{ value: 2, status: 'DONE' }] };
  const full = { ...paid, status: 'REFUNDED', refunds: [...partial.refunds, { value: 5.65, status: 'DONE' }] };
  const notice = (event, eventId, min, payment) => normalizeAsaasWebhook({ id: eventId, event, dateCreated: at(min), payment });
  const partialNotice = notice('PAYMENT_PARTIALLY_REFUNDED', 'evt_pix_partial_after_delete', 2, partial);
  const fullNotice = notice('PAYMENT_REFUNDED', 'evt_pix_full_after_delete', 3, full);
  let inbox = s.openInbox();
  s.lookup.set(id, partial);
  assert.equal(inbox.accept(partialNotice), true);
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(s.orders(), [order]);
  assert.equal(inbox.accept(fullNotice), true);
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(s.orders(), [order]);

  s.reopen({ cfg: null, recoveryCfg: buddyTopupRecoveryConfig(env) });
  inbox = s.openInbox();
  s.lookup.set(id, full);
  s.now += 5_000;
  const callsBeforeRetry = s.calls.length;
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(s.calls.slice(callsBeforeRetry).map(({ request, method }) => [method, request.pathname]),
    [['GET', `/v3/payments/${id}`]]);
  const refundedOrder = { ...order, status: 'refunded' };
  assert.deepEqual(s.orders(), [refundedOrder]);
  assert.equal(inbox.accept(fullNotice), false);
  assert.equal(inbox.accept(partialNotice), false);
  s.lookup.set(id, partial);
  assert.equal(inbox.accept(notice('PAYMENT_PARTIALLY_REFUNDED', 'evt_pix_late_partial_after_delete', 2, partial)), true);
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(s.orders(), [refundedOrder]);
  assert.equal(s.changes + s.sharedChanges, 0);
});

test('closing a removed shared checkout does not touch an already paid lot in another wallet', async t => {
  const s = setup(t, [sharedPack]);
  s.targets.set('caio', [groupTarget]);
  assert.equal((await s.call('POST', 'caio', purchase())).status, 201);
  s.lookup.set(id, s.payment());
  await s.paymentEvent('PAYMENT_RECEIVED', 'evt_group_caio_received', 1);
  const lot = [...s.sharedGrants.values()][0];
  assert.equal(lot.userId, 'caio');

  s.targets.set('ana', [trainerTarget]);
  const nextId = 'sandbox-checkout-account-removed';
  s.checkoutHook = () => Response.json({ id: nextId });
  assert.equal((await s.begin(purchase(trainerTarget))).status, 201);
  s.cancelHook = id => {
    assert.equal(id, nextId);
    return Response.json({ id, status: 'CANCELED' });
  };
  s.api.removeUser('ana');
  await s.api.retryRemovedCheckouts();
  assert.equal((await s.call('GET', 'caio')).body.checkout.status, 'paid');
  assert.equal(s.sharedChanges, 1);
  assert.deepEqual([...s.sharedGrants.values()], [lot]);
  assert.equal(s.orders().find(order => order.removed).status, 'cancelled');
});
