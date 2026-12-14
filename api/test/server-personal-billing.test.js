import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { boundPort, eventually, pendingAsaasEvents } from './helpers.mjs';

test('a pending Personal checkout finds the compatible first payment on a paused restart without a second webhook', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-personal-http-'));
  const now = Date.parse('2026-01-31T13:00:00Z');
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const plan = { id: 'personal', label: 'Personal 2 vagas', amountCents: 990, seats: 2, buddyCredits: 20 };
  const checkoutId = 'checkout_personal_fixture';
  const paymentId = 'pay_personal_fixture';
  const subscriptionId = 'sub_personal_fixture';
  const webhook = '/api/billing/asaas/webhook';
  const route = '/api/billing/personal';
  const put = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const accounts = ['ana', 'caio'].map(id => ({ id, name: id }));
  put('db.json', { users: accounts, creds: [], subs: [], invites: [] });
  put('org.json', { v: 1, trainers: accounts.map(({ id }) => ({ userId: id, since: 1 })) });

  const shim = path.join(dir, 'provider.mjs');
  const checkoutFile = path.join(dir, 'provider-checkout.json');
  const linked = path.join(dir, 'provider-subscription-linked');
  const detailMayAnswer = path.join(dir, 'provider-detail-may-answer');
  const detailConfirmed = path.join(dir, 'provider-detail-confirmed');
  const providerLog = path.join(dir, 'provider-calls');
  fs.writeFileSync(shim, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const [checkoutFile, linked, detailMayAnswer, detailConfirmed, checkoutId, paymentId, subscriptionId] =
      ${JSON.stringify([checkoutFile, linked, detailMayAnswer, detailConfirmed, checkoutId, paymentId, subscriptionId])};
    Date.now = () => ${now};
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in Personal fixture.');
      appendFileSync(${JSON.stringify(providerLog)}, options.method + ' ' + parsed.pathname + '\\n');
      if (parsed.pathname === '/v3/checkouts' && options.method === 'POST') {
        const order = JSON.parse(options.body);
        if (order.chargeTypes.join() !== 'RECURRENT' || order.billingTypes.join() !== 'CREDIT_CARD' ||
            order.items[0].value !== ${plan.amountCents / 100}) throw Error('Checkout mismatch.');
        writeFileSync(checkoutFile, JSON.stringify(order), { flag: 'wx' });
        return new Response(null, { status: 503 });
      }
      if (options.method !== 'GET') throw Error('Unexpected provider mutation.');
      const order = JSON.parse(readFileSync(checkoutFile, 'utf8'));
      const listedPayment = { id: paymentId, status: 'CONFIRMED', checkoutSession: checkoutId,
        subscription: existsSync(linked) ? subscriptionId : null, externalReference: order.externalReference,
        dueDate: order.subscription.nextDueDate, billingType: 'CREDIT_CARD', value: order.items[0].value, refunds: null };
      const competingPayment = { ...listedPayment, id: paymentId + '_other', subscription: 'sub_personal_other', status: 'PENDING' };
      if (parsed.pathname === '/v3/payments' && parsed.searchParams.get('checkoutSession') === checkoutId) {
        return Response.json({ data: [competingPayment, listedPayment], hasMore: false });
      }
      if (parsed.pathname === '/v3/payments/' + competingPayment.id) {
        return Response.json({ ...competingPayment, status: 'CONFIRMED', value: order.items[0].value + 10 });
      }
      if (parsed.pathname === '/v3/payments/' + paymentId) {
        while (existsSync(linked) && !existsSync(detailMayAnswer)) await delay(10);
        const status = existsSync(detailConfirmed) ? 'CONFIRMED' : 'PENDING';
        return Response.json({ ...listedPayment, status });
      }
      if (parsed.pathname === '/v3/subscriptions/' + subscriptionId && existsSync(linked)) {
        return Response.json({ id: subscriptionId, status: 'ACTIVE', externalReference: order.externalReference,
          cycle: 'MONTHLY', billingType: 'CREDIT_CARD', value: order.items[0].value });
      }
      throw Error('Unexpected provider request.');
    };
  `);

  let child, closed, address;
  async function stop() {
    if (!child) return;
    child.kill();
    await closed;
    child = null;
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function start(enabled, { key = true, webhookToken = true } = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', shim, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', TRAINERS: 'on',
        ASAAS_PERSONAL_SANDBOX: enabled, ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'ana,caio',
        ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([plan]),
        ...(key ? { ASAAS_SANDBOX_API_KEY: 'sandbox-fixture' } : {}),
        ...(webhookToken ? { ASAAS_SANDBOX_WEBHOOK_TOKEN: token } : {}) },
    });
    closed = once(child, 'close');
    let log = '';
    child.stdout.on('data', data => { log += data; });
    child.stderr.on('data', data => { log += data; });
    address = `http://127.0.0.1:${await boundPort(child, () => log)}`;
  }

  async function call(endpoint, { uid, body, headers } = {}) {
    const payload = `${uid}:${now + 60_000}:0`;
    const signed = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
    const response = await fetch(address + endpoint, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(uid ? { Cookie: `__Host-gymsid=${signed}` } : {}), ...headers } });
    return { status: response.status, body: await response.json() };
  }
  const owner = { uid: 'ana' };
  const buy = () => call(route, { ...owner, body: { planId: plan.id } });
  const journalBytes = () => fs.readFileSync(path.join(dir, 'billing', 'asaas-sandbox.json'));
  const journal = () => JSON.parse(journalBytes());
  const providerCalls = () => fs.readFileSync(providerLog, 'utf8');
  async function assertOfflineOrder(cancelPath, orderId) {
    const before = journalBytes();
    const calls = providerCalls();
    const denied = await call(route + cancelPath, { ...owner, body: { orderId } });
    assert.equal(denied.status, 503);
    assert.equal(denied.body.code, 'billing-provider-unavailable');
    assert.equal((await call(route + cancelPath, { uid: 'caio', body: { orderId } })).status, 404);
    assert.equal((await call(route, { uid: 'caio' })).status, 404);
    assert.equal((await buy()).status, 404);
    assert.deepEqual(journalBytes(), before);
    assert.equal(providerCalls(), calls);
  }

  await start('1');
  assert.equal((await buy()).status, 503);
  assert.equal((await buy()).body.code, 'billing-checkout-pending');
  const { externalReference } = JSON.parse(fs.readFileSync(checkoutFile, 'utf8'));
  const created = { id: 'evt_personal_checkout_active', event: 'CHECKOUT_CREATED',
    checkout: { id: checkoutId, externalReference, status: 'ACTIVE', chargeTypes: ['RECURRENT'] } };
  const notify = body => call(webhook, { body, headers: { 'asaas-access-token': token } });
  await start('1', { key: false });
  assert.equal((await notify(created)).status, 200);
  assert.ok(pendingAsaasEvents(dir, secret).some(row => row.event.id === created.id && row.attempts === 0));
  assert.equal((await call(route, owner)).body.checkout.url, undefined);

  await start('1');
  await eventually(() => journal().orders[0].status === 'ready');
  assert.equal((await notify(created)).status, 200);
  const order = await buy();
  assert.equal(order.status, 200);
  assert.equal(order.body.checkout.status, 'ready');
  assert.equal(order.body.checkout.orderId, externalReference);
  assert.equal(order.body.checkout.url, `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}`);
  assert.equal(order.body.plan.limit, 0);
  assert.equal(providerCalls().split('\n').filter(line => line === 'POST /v3/checkouts').length, 1);
  const checkoutBefore = journalBytes();
  const callsBefore = providerCalls();
  await start('1', { key: false });
  const offlineCheckout = await call(route, owner);
  assert.equal(offlineCheckout.status, 200);
  assert.equal(offlineCheckout.body.providerAvailable, false);
  assert.equal(offlineCheckout.body.canStartCheckout, false);
  assert.deepEqual(offlineCheckout.body.plans, []);
  assert.deepEqual(offlineCheckout.body.checkout, {
    orderId: order.body.checkout.orderId, planId: plan.id, status: 'ready', canCancel: false,
  });
  await assertOfflineOrder('/checkout/cancel', order.body.checkout.orderId);
  await start('1');
  assert.deepEqual((await call(route, owner)).body.checkout, order.body.checkout);
  assert.deepEqual(journalBytes(), checkoutBefore);
  assert.equal(providerCalls(), callsBefore);

  const notice = { id: 'evt_personal_paid', event: 'CHECKOUT_PAID',
    checkout: { id: checkoutId, status: 'PAID', chargeTypes: ['RECURRENT'] } };
  const paid = (body = notice) => notify(body);
  const pendingEvent = id => pendingAsaasEvents(dir, secret).find(row => row.event.id === id && row.attempts > 0);
  assert.deepEqual(await paid(), { status: 200, body: { ok: true } });
  await eventually(() => pendingEvent(notice.id));
  const pending = (await call(route, owner)).body;
  assert.equal(pending.checkout.status, 'reconciling');
  assert.equal(pending.plan.limit, 0);
  assert.equal(journal().orders[0].checkoutPaid, true);
  assert.deepEqual(journal().events, [created.id]);

  fs.writeFileSync(linked, '');
  const detailNotice = { ...notice, id: 'evt_personal_waiting_detail' };
  assert.equal((await paid(detailNotice)).status, 200);
  assert.ok(pendingAsaasEvents(dir, secret).some(row => row.event.id === detailNotice.id && row.attempts === 0));
  assert.equal((await call(route, owner)).body.plan.limit, 0);
  fs.writeFileSync(detailMayAnswer, '');
  await eventually(() => pendingEvent(detailNotice.id));
  const awaitingDetail = (await call(route, owner)).body;
  assert.equal(awaitingDetail.checkout.status, 'reconciling');
  assert.equal(awaitingDetail.plan.limit, 0);
  assert.equal(awaitingDetail.plan.buddyCredits ?? 0, 0);
  assert.deepEqual(journal().orders[0].payments, []);
  assert.deepEqual(journal().events, [created.id]);

  await stop();
  fs.writeFileSync(detailConfirmed, '');
  await start('0');
  let recovered = await call(route, owner);
  for (let attempts = 0; attempts < 50 && recovered.body.plan?.limit === 0; attempts++) {
    await delay(20);
    recovered = await call(route, owner);
  }
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.plans, []);
  assert.equal(recovered.body.plan.limit, 2);
  assert.equal(recovered.body.renewal.orderId, order.body.checkout.orderId);
  assert.equal(recovered.body.renewal.status, 'active');
  assert.equal(recovered.body.plan.buddyCredits, 20);
  assert.equal((await buy()).status, 404);
  assert.equal((await call(route, { uid: 'caio' })).status, 404);

  const settled = journal();
  assert.deepEqual(settled.events, [created.id]);
  assert.ok(providerCalls().includes('GET /v3/payments/' + paymentId + '_other\n'));
  assert.equal(settled.orders[0].subscriptionId, subscriptionId);
  assert.deepEqual(settled.orders[0].payments.map(({ id, paid }) => [id, paid]), [[paymentId, true]]);
  const cycleBefore = journalBytes();
  await start('1', { key: false, webhookToken: false });
  const offlineRenewal = await call(route, owner);
  assert.equal(offlineRenewal.status, 200);
  assert.equal(offlineRenewal.body.providerAvailable, false);
  assert.equal(offlineRenewal.body.canStartCheckout, false);
  assert.deepEqual(offlineRenewal.body.plans, []);
  assert.deepEqual(offlineRenewal.body.plan, recovered.body.plan);
  assert.deepEqual(offlineRenewal.body.renewal, { ...recovered.body.renewal, canCancel: false });
  await assertOfflineOrder('/cancel', order.body.checkout.orderId);
  await start('0');
  const resumed = await call(route, owner);
  assert.equal(resumed.body.providerAvailable, true);
  assert.deepEqual(resumed.body.renewal, recovered.body.renewal);
  assert.deepEqual(resumed.body.plan, recovered.body.plan);
  assert.deepEqual(journalBytes(), cycleBefore);
  assert.doesNotMatch(providerCalls(), /DELETE|\/cancel/);

  for (let retries = 0; retries < 2; retries++) assert.equal((await paid()).status, 200);
  assert.deepEqual(journal().orders, settled.orders);
});
