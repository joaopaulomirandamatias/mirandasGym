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
  test(`Asaas confirmation funds the real ${source} wallet, then refunds only the original lot`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-shared-topups-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const users = new Map(['admin', 'owner', 'member'].map(id => [id, { id, name: id }]));
    const accounts = new Set(['owner', 'member']);
    const readSession = req => users.get(req.uid);
    const readBody = async req => req.body;
    const json = (res, status, body) => Object.assign(res, { status, body });
    let time = TIME;
    const now = () => time;
    const personalCycle = { ownerId: 'owner', startsAt: TIME, expiresAt: TIME + DAY, buddyCredits: 1 };
    const cfg = {
      accounts,
      catalog: [{ id: 'extra', label: 'Teste', credits: 2, amountCents: 501, sources: [source] }],
      returnUrl: 'https://budboost.example/#/buddy/credits',
    };
    let checkout;
    let state = 'CONFIRMED';
    let lookupUnavailable = false;
    let listCalls = 0;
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
    const buddy = createBuddyRoutes({
      dir: path.join(dir, 'buddy'), secret: 'fixture-shared-credits', now, enabled: true, json, readSession, readBody,
      requireAdmin: req => req.uid === 'admin' ? users.get('admin') : null,
      userById: uid => users.get(uid),
      ownerCycle: uid => source === 'trainer' && uid === 'owner' ? personalCycle : null,
      memberCycle: uid => source === 'trainer' && uid === 'member' ? { ...personalCycle, grantId: 'link' } : null,
      personalMembers: uid => uid === 'owner' ? [{ uid: 'member', grantId: 'link' }] : [],
      sharedTopupConsumer: uid => accounts.has(uid),
      answer: async () => ({ ok: true, answer: 'Comece com uma caminhada.', sources: [] }),
    });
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
        ownerId: 'owner', revision: null, action: 'start', limit: 1, expiresAt: TIME + DAY, memberIds: ['owner', 'member'],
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

    const funding = async () => (await call(buddy, 'GET /api/buddy', 'member')).body.fundingOptions.find(option => option.source === source);
    const begin = async () => call(buddy, 'POST /api/buddy/chat', 'member', {
      requestId: `${TIME}-${randomUUID()}`, question: 'Como começar a caminhar?', funding: source, fundingKey: (await funding()).fundingKey,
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

    state = 'REFUNDED';
    assert.equal(await paymentEvent('refund', 'PAYMENT_REFUNDED', 4), true);
    assert.equal((await funding()).credits, 0);
    assert.equal((await call(buddy, 'GET /api/buddy', 'member')).body.history.length, 2);
    // The confirmed v1 link still owns this lot, including its spent credit, after restarts and sales pause.
    assert.equal(listCalls, 1);
  });
}
