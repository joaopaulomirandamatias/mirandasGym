import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAsaasInbox } from '../billing/asaas-inbox.js';
import { createBuddyTopups } from '../billing/topups-routes.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';

const TOPUPS = '/api/billing/buddy/topups';
const TIME = Date.UTC(2026, 11, 5, 12);
const DAY = 86_400_000;

for (const source of ['group', 'trainer']) {
  test(`the ${source} wallet keeps authorized quotas after renewal and refunds only the original lot`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-shared-topups-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const users = new Map(['admin', 'owner', 'member', 'guest'].map(id => [id, { id, name: id }]));
    const accounts = new Set(['owner', 'member']);
    const readSession = req => users.get(req.uid);
    const readBody = async req => req.body;
    const json = (res, status, body) => Object.assign(res, { status, body });
    let time = TIME;
    const now = () => time;
    const personalCycle = { ownerId: 'owner', startsAt: TIME, expiresAt: TIME + DAY, buddyCredits: 1 };
    let groupRenewal;
    const cfg = {
      accounts,
      catalog: [{ id: 'extra', label: 'Teste', credits: 2, amountCents: 501, sources: [source] }],
      returnUrl: 'https://budboost.example/#/buddy/credits',
    };
    let checkout;
    let state = 'CONFIRMED';
    let lookupUnavailable = false;
    let listCalls = 0;
    const reply = { ok: true, answer: 'Comece com uma caminhada.', sources: [] };
    let answer = async () => reply;
    const provider = {
      async createCheckout(order) {
        checkout = order;
        return { id: 'sandbox-checkout', url: 'https://sandbox.asaas.com/checkoutSession/show?id=sandbox-checkout' };
      },
      async listCheckoutPayments(id) {
        assert.equal(id, 'sandbox-checkout');
        listCalls++;
        return [{ id: 'pay_sandbox', checkoutId: id }];
      },
      async lookupPayment(id) {
        assert.equal(id, 'pay_sandbox');
        if (lookupUnavailable) throw new Error('simulated Asaas lookup outage');
        return { id, status: state, checkoutId: 'sandbox-checkout', reference: checkout.reference,
          amountCents: 501, billingType: 'CREDIT_CARD', detached: true, refundedAmountCents: state === 'REFUNDED' ? 501 : 0 };
      },
    };
    const startBuddy = () => createBuddyRoutes({
      dir: path.join(dir, 'buddy'), secret: 'fixture-shared-credits', now, enabled: true, json, readSession, readBody,
      requireAdmin: req => req.uid === 'admin' ? users.get('admin') : null,
      userById: uid => users.get(uid),
      ownerCycle: uid => source === 'trainer' && uid === 'owner' ? personalCycle : null,
      memberCycle: uid => source === 'trainer' && uid === 'owner' ? personalCycle :
        source === 'trainer' && ['member', 'guest'].includes(uid) ? { ...personalCycle, grantId: 'link-' + uid } : null,
      personalMembers: uid => uid === 'owner' ? ['member', 'guest'].map(uid => ({ uid, grantId: 'link-' + uid })) : [],
      paidGroupCycle: (uid, groupId) => uid === 'owner' && groupRenewal && groupRenewal.groupId === groupId ? groupRenewal : null,
      sharedTopupConsumer: uid => accounts.has(uid),
      answer: (...args) => answer(...args),
    });
    let buddy = startBuddy();
    const startBilling = (sales = cfg) => createBuddyTopups({
      cfg: sales, file: path.join(dir, 'orders.json'), readSession, readBody, json, wallet: buddy.wallet, now, provider,
    });
    let billing = startBilling();
    t.after(() => billing.stop());
    const call = async (module, route, uid, body) => {
      const res = {};
      await module.routes[route]({ uid, body, url: route.split(' ')[1] }, res);
      return res;
    };
    if (source === 'group') {
      const started = await call(buddy, 'PUT /api/admin/buddy/friends', 'admin', {
        ownerId: 'owner', revision: null, action: 'start', limit: 1, expiresAt: TIME + DAY, memberIds: ['owner', 'member', 'guest'],
      });
      assert.equal(started.status, 200);
    }
    const catalog = await call(billing, `GET ${TOPUPS}`, 'owner');
    const [target] = catalog.body.destinations;
    assert.equal(target.source, source);
    assert.equal((await call(billing, `GET ${TOPUPS}`, 'member')).status, 404);
    const created = await call(billing, `POST ${TOPUPS}`, 'owner', { source, targetKey: target.targetKey, packId: 'extra' });
    assert.equal(created.status, 201);
    const notice = (event, type, seconds = 0) => ({
      id: event, type, at: new Date(TIME + seconds * 1000).toISOString().slice(0, 19),
      payment: { id: 'pay_sandbox', checkoutId: 'sandbox-checkout', reference: checkout.reference },
    });
    const paymentEvent = (...args) => billing.handleWebhook(notice(...args));
    const openInbox = () => createAsaasInbox({ file: path.join(dir, 'inbox.enc'), secret: 'fixture-shared-topup-inbox',
      now, process: event => billing.handleWebhook(event) });
    assert.equal(await paymentEvent('confirmed', 'PAYMENT_CONFIRMED'), true);
    billing.stop();
    billing = startBilling();
    assert.equal(await paymentEvent('confirmed-replay', 'PAYMENT_CONFIRMED'), true);

    const funding = async (uid = 'member') => (await call(buddy, 'GET /api/buddy', uid)).body.fundingOptions.find(option => option.source === source);
    const begin = async () => call(buddy, 'POST /api/buddy/chat', 'member', {
      requestId: `${now()}-${randomUUID()}`, question: 'Como começar a caminhar?', funding: source, fundingKey: (await funding()).fundingKey,
    });
    assert.equal((await call(buddy, 'POST /api/buddy/consent', 'member', { accepted: true, version: 1 })).status, 200);
    assert.equal((await funding()).credits, 3);
    assert.equal((await begin()).status, 200);
    assert.equal((await funding()).monthlyCredits, 0);
    assert.equal((await funding()).extraCredits, 2);
    assert.equal((await begin()).status, 200);
    assert.equal((await funding()).extraCredits, 1);

    lookupUnavailable = true;
    const chargeback = () => paymentEvent('chargeback', 'PAYMENT_CHARGEBACK_REQUESTED', 2);
    await assert.rejects(chargeback(), /confirmation pending/);
    billing.stop();
    billing = startBilling(null);
    assert.equal((await funding()).credits, 0);
    const blocked = await begin();
    assert.equal(blocked.status, 402);
    assert.equal(blocked.body.code, 'insufficient-credits');

    lookupUnavailable = false;
    state = 'CHARGEBACK_REQUESTED';
    assert.equal(await chargeback(), true);
    assert.equal((await funding()).credits, 0);
    const restored = notice('restored', 'PAYMENT_RECEIVED', 3);
    let inbox = openInbox();
    assert.equal(inbox.accept(restored), true);
    assert.equal(await inbox.run(), 1);
    assert.equal((await funding()).credits, 0);

    billing.stop();
    billing = startBilling(null);
    inbox = openInbox();
    assert.equal(inbox.accept(restored), false);
    time += 4_999;
    state = 'RECEIVED';
    assert.equal(await inbox.run(), 0);
    assert.equal((await funding()).extraCredits, 0);
    time++;
    assert.equal(await inbox.run(), 1);
    assert.equal((await funding()).extraCredits, 1);
    assert.equal(inbox.accept(restored), false);
    assert.equal(await inbox.run(), 0);

    const originalGroup = source === 'group' ? buddy.groupSubscriptionTarget('owner') : null;
    time = TIME + DAY + 1;
    if (originalGroup) {
      groupRenewal = { groupId: originalGroup, billingId: 'paid-group-cycle', startsAt: time, expiresAt: time + DAY, buddyCredits: 1 };
    } else Object.assign(personalCycle, { startsAt: time, expiresAt: time + DAY });
    accounts.delete('owner');
    billing.stop();
    buddy = startBuddy();
    billing = startBilling(null);
    assert.equal((await funding()).credits, 2);
    assert.equal((await funding()).extraCredits, 1);
    assert.equal((await funding('owner')).credits, 1);
    assert.equal((await funding('owner')).extraCredits, undefined);
    assert.equal((await funding('guest')).credits, 1);
    assert.equal((await funding('guest')).extraCredits, undefined);

    const allocations = source === 'group' ? '/api/buddy/friends/allocations' : '/api/buddy/personal-credits/allocations';
    const allocationState = () => call(buddy, `GET ${allocations}`, 'owner').then(result => result.body);
    const allocate = async (userId, limit) => call(buddy, `PUT ${allocations}`, 'owner', {
      revision: (await allocationState()).revision, allocations: [{ userId, limit }],
    });
    const pool = await allocationState();
    assert.deepEqual([pool.available, pool.ownerAvailable, pool.extraCredits], [2, 1, 1]);
    assert.equal((await allocate('guest', 2)).body.code, 'allocation-over-budget');
    const both = await call(buddy, `PUT ${allocations}`, 'owner', {
      revision: (await allocationState()).revision, allocations: [{ userId: 'member', limit: 1 }, { userId: 'guest', limit: 1 }],
    });
    assert.equal(both.status, 200);
    const guest = await funding('guest');
    assert.equal(guest.credits, 1);
    assert.equal(guest.extraCredits, undefined);
    const member = await funding();
    assert.deepEqual([member.monthlyCredits, member.extraCredits], [0, 1]);

    assert.equal((await allocate('member', 1)).status, 200);
    assert.equal((await allocationState()).ownerAvailable, 1);
    assert.equal((await funding('owner')).credits, 1);
    assert.equal((await allocate('member', 2)).status, 200);
    assert.equal((await funding('owner')).credits, 0);

    accounts.delete('member');
    assert.equal((await allocationState()).available, 1);
    assert.equal((await funding()).extraCredits, undefined);
    assert.equal((await allocate('member', 2)).body.code, 'allocation-over-budget');
    accounts.add('member');

    assert.equal((await begin()).body.credits, 1);
    const entered = Promise.withResolvers();
    const pendingReply = Promise.withResolvers();
    answer = () => { entered.resolve(); return pendingReply.promise; };
    const pendingChat = begin();
    await entered.promise;
    const peopleKey = source === 'group' ? 'members' : 'students';
    const memberQuota = async () => (await allocationState())[peopleKey].find(row => row.userId === 'member');
    try {
      const held = await memberQuota();
      assert.deepEqual([held.used, held.pending, held.available], [1, 1, 0]);
      assert.equal((await allocate('member', 1)).body.code, 'allocation-below-use');

      state = 'REFUNDED';
      assert.equal(await paymentEvent('refund', 'PAYMENT_REFUNDED', Math.ceil((time - TIME) / 1_000)), true);
    } finally { pendingReply.resolve(reply); }
    assert.equal((await pendingChat).body.code, 'cancelled');
    const refunded = await memberQuota();
    assert.deepEqual([refunded.used, refunded.pending, refunded.available], [1, 0, 0]);
    assert.equal((await funding()).credits, 0);
    assert.equal((await call(buddy, 'GET /api/buddy', 'member')).body.history.length, 3);
    // The confirmed v1 link still owns this lot, including its spent credit, after restarts and sales pause.
    assert.equal(listCalls, 1);
  });
}
