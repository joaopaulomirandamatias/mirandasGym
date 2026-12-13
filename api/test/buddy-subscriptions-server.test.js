import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deriveKey, open } from '../integrations/crypto.js';
import { boundPort, eventually } from './helpers.mjs';

test('the recurring-only pilot exposes the catalog to eligible web sessions and authenticates the common webhook', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-recurring-server-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const users = [{ id: 'ana', name: 'Ana' }, { id: 'caio', name: 'Caio' }, { id: 'admin', name: 'Admin', admin: true }];
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  const catalog = [{ id: 'subscription-test', kind: 'individual', label: 'Teste', credits: 20, amountCents: 2300 },
    { id: 'group-test', kind: 'group', label: 'Grupo teste', credits: 50, amountCents: 4500 }];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', ADMIN_UIDS: '',
      BUDDY_ENABLED: '1', OPENAI_API_KEY: 'test-dummy-key-not-used', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '1', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'ana',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(catalog), ASAAS_SANDBOX_API_KEY: 'test-dummy-key-not-used',
      ASAAS_SANDBOX_WEBHOOK_TOKEN: token
    }
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; fs.rmSync(dir, { recursive: true, force: true }); });
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  const address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  const credential = uid => {
    const data = `${uid}:${Date.now() + 60_000}:0`;
    return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
  };
  const web = uid => ({ Cookie: `__Host-gymsid=${credential(uid)}` });
  async function call(endpoint, { method = 'GET', headers, body } = {}) {
    const response = await fetch(address + endpoint, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }

  const subscriptions = '/api/billing/buddy/subscriptions';
  const config = '/api/config';
  assert.equal((await call(config)).body.billing, undefined);
  const bearer = { Authorization: `Bearer ${credential('ana')}` };
  assert.equal((await call(config, { headers: bearer })).body.billing, undefined);
  assert.deepEqual((await call(config, { headers: web('ana') })).body.billing, { buddySubscriptionsSandbox: true });
  assert.equal((await call(subscriptions, { headers: bearer })).status, 404);
  assert.equal((await call(subscriptions, { headers: web('caio') })).status, 404);
  assert.deepEqual((await call(subscriptions, { headers: web('ana') })).body.plans, catalog.slice(0, 1));
  assert.equal((await call(subscriptions, { method: 'POST', headers: web('ana'), body: { planId: 'not-offered' } })).body.code, 'billing-plan-invalid');
  const crossSite = await call(subscriptions, { method: 'POST', headers: { ...web('ana'), Origin: 'https://other.example',
    'Sec-Fetch-Site': 'cross-site' }, body: { planId: catalog[0].id } });
  assert.equal(crossSite.body.code, 'origin-mismatch');

  const provisionGroup = await call('/api/admin/buddy/friends', { method: 'PUT', headers: web('admin'),
    body: { ownerId: 'ana', revision: null, action: 'start', limit: 0, expiresAt: Date.now() + 60_000, memberIds: ['ana', 'caio'] } });
  assert.equal(provisionGroup.status, 200);
  assert.deepEqual((await call(subscriptions, { headers: web('ana') })).body.plans, catalog);

  const webhook = '/api/billing/asaas/webhook';
  const event = { id: 'evt_1', event: 'CHECKOUT_PAID', checkout: { id: 'unrelated', externalReference: 'buddy_subscription_unknown',
    chargeTypes: ['RECURRENT'] } };
  assert.equal((await call(webhook, { method: 'POST', body: event })).status, 401);
  assert.equal((await call(webhook, { method: 'POST', body: event, headers: { 'asaas-access-token': token } })).status, 200);
  assert.equal((await call(subscriptions, { headers: web('ana') })).body.subscriptions.group.status, 'none');
});

test('an existing subscription survives allowlist changes and a sandbox checkout pause across restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-recurring-continuity-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const plan = { id: 'plus', kind: 'individual', label: 'Plus', credits: 20, amountCents: 2300 };
  const users = ['ana', 'caio', 'dora'].map(id => ({ id, name: id }));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));

  const providerFixture = path.join(dir, 'provider.mjs');
  const checkoutFile = path.join(dir, 'provider-checkout.json');
  const paymentFile = path.join(dir, 'provider-payment.json');
  const cancellations = path.join(dir, 'provider-cancellations');
  const checkoutId = 'checkout_subscription_fixture';
  const subscriptionId = 'sub_subscription_fixture';
  fs.writeFileSync(providerFixture, `
    import assert from 'node:assert/strict';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const [checkoutFile, paymentFile, cancellations, checkoutId, subscriptionId] =
      ${JSON.stringify([checkoutFile, paymentFile, cancellations, checkoutId, subscriptionId])};
    Date.now = () => Date.parse(process.env.FIXTURE_DATE + 'T12:00:00Z') + Number(process.env.FIXTURE_CLOCK_ADVANCE);
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api-sandbox.asaas.com');
      if (options.method === 'POST' && url.pathname === '/v3/checkouts') {
        const checkout = JSON.parse(options.body);
        assert.deepEqual(checkout.chargeTypes, ['RECURRENT']);
        assert.equal(checkout.subscription.cycle, 'MONTHLY');
        assert.equal(checkout.items[0].value, ${plan.amountCents / 100});
        writeFileSync(checkoutFile, JSON.stringify(checkout), { flag: 'wx' });
        return Response.json({ id: checkoutId });
      }
      if (options.method === 'GET' && url.pathname.startsWith('/v3/payments/')) {
        const payment = JSON.parse(readFileSync(paymentFile, 'utf8'));
        assert.equal(url.pathname, '/v3/payments/' + payment.id);
        return Response.json(payment);
      }
      if (options.method === 'GET' && url.pathname === '/v3/payments') {
        assert.equal(url.searchParams.get('checkoutSession'), checkoutId);
        const payment = JSON.parse(readFileSync(paymentFile, 'utf8'));
        return Response.json({ data: payment.checkoutSession === checkoutId ? [payment] : [] });
      }
      if (options.method === 'GET' && url.pathname === '/v3/subscriptions/' + subscriptionId) {
        const checkout = JSON.parse(readFileSync(checkoutFile, 'utf8'));
        return Response.json({ id: subscriptionId, status: 'ACTIVE', cycle: 'MONTHLY',
          billingType: 'CREDIT_CARD', value: checkout.items[0].value, externalReference: checkout.externalReference });
      }
      if (options.method === 'DELETE' && url.pathname === '/v3/subscriptions/' + subscriptionId) {
        appendFileSync(cancellations, subscriptionId + '\\n');
        return Response.json({ id: subscriptionId, deleted: true });
      }
      throw new Error('Unexpected fetch in the local provider fixture.');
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
  async function start(fixtureDate, accounts, enabled = '1', advanceClock = 0) {
    await stop();
    child = spawn(process.execPath, ['--import', providerFixture, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
        PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test',
        FIXTURE_DATE: fixtureDate, FIXTURE_CLOCK_ADVANCE: String(advanceClock),
        BUDDY_ENABLED: '1', OPENAI_API_KEY: 'synthetic-fixture-key',
        BUDBOOST_APP_ACCESS_PILOT: '1', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'ana,caio',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: enabled, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: accounts,
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([plan]), ASAAS_SANDBOX_API_KEY: 'synthetic-fixture-key',
        ASAAS_SANDBOX_WEBHOOK_TOKEN: token,
      },
    });
    closed = once(child, 'close');
    let logs = '';
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
    address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  }
  const credential = uid => {
    const data = `${uid}:${Date.UTC(2027, 2, 1)}:0`;
    return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
  };
  const web = uid => ({ Cookie: `__Host-gymsid=${credential(uid)}` });
  const owner = web('ana');
  const bearer = { Authorization: `Bearer ${credential('ana')}` };
  async function call(endpoint, headers = {}, body) {
    const response = await fetch(address + endpoint, { method: body ? 'POST' : 'GET',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const subscriptions = '/api/billing/buddy/subscriptions';
  const cancellation = subscriptions + '/cancel';
  const config = '/api/config';
  const get = headers => call(subscriptions, headers);
  const access = async headers => (await call(config, headers)).body.appAccess;
  const credits = async () => (await call('/api/buddy', owner)).body.credits;
  const inboxFile = path.join(dir, 'billing', 'asaas-inbox.enc');
  const inboxKey = deriveKey(`budboost-asaas-inbox:${secret}`);
  const inbox = () => JSON.parse(open(inboxKey, fs.readFileSync(inboxFile, 'utf8'), 'budboost-asaas-inbox:v1'));
  const retried = eventId => inbox().pending.some(row => row.event.id === eventId && row.attempts > 0);
  async function pay(dueDate, { first = false, awaitingCheckoutLink = false, awaitingPaymentDate = false,
    status = 'CONFIRMED', event = 'PAYMENT_CONFIRMED', noticeId = `evt_pay_${dueDate}`, time = '12:00:00' } = {}) {
    const checkout = JSON.parse(fs.readFileSync(checkoutFile, 'utf8'));
    const payment = { id: `pay_${dueDate}`, subscription: subscriptionId, externalReference: checkout.externalReference,
      value: checkout.items[0].value, status, billingType: 'CREDIT_CARD', dueDate,
      paymentDate: awaitingPaymentDate ? undefined : dueDate,
      ...(first ? { checkoutSession: checkoutId } : {}) };
    fs.writeFileSync(paymentFile, JSON.stringify(awaitingCheckoutLink ? { ...payment, checkoutSession: null } : payment));
    return call('/api/billing/asaas/webhook', { 'asaas-access-token': token },
      { id: noticeId, event, dateCreated: dueDate + 'T' + time, payment });
  }

  await start('2026-12-05', 'ana');
  assert.equal((await call(subscriptions, owner, { planId: plan.id })).status, 201);
  assert.equal((await access(owner)).tier, 'free');
  const unlinked = await pay('2026-12-05', { first: true, awaitingCheckoutLink: true });
  assert.deepEqual(unlinked, { status: 200, body: { ok: true } });
  await eventually(() => retried('evt_pay_2026-12-05'));
  assert.equal((await access(owner)).tier, 'free');
  assert.equal(await credits(), 0);

  const checkout = JSON.parse(fs.readFileSync(checkoutFile, 'utf8'));
  const paidCheckout = { id: 'evt_paid_checkout', event: 'CHECKOUT_PAID', dateCreated: '2026-12-05T12:00:00',
    checkout: { id: checkoutId, externalReference: checkout.externalReference, status: 'PAID', chargeTypes: ['RECURRENT'] } };
  const notified = await call('/api/billing/asaas/webhook', { 'asaas-access-token': token }, paidCheckout);
  assert.deepEqual(notified, { status: 200, body: { ok: true } });
  await eventually(() => retried(paidCheckout.id));
  const linked = { ...JSON.parse(fs.readFileSync(paymentFile, 'utf8')), checkoutSession: checkoutId };
  fs.writeFileSync(paymentFile, JSON.stringify(linked));
  await start('2026-12-05', 'ana', '0');
  await eventually(async () => (await access(bearer)).tier === 'essential');
  assert.equal(await credits(), plan.credits);
  assert.equal((await pay('2026-12-05', { first: true })).status, 200);
  const initial = (await get(owner)).body.subscriptions.individual;
  assert.equal(initial.status, 'active');
  assert.equal((await access(owner)).expiresAt, initial.expiresAt);
  assert.equal(await credits(), plan.credits);

  await start('2026-12-05', 'caio');
  const retained = await get(owner);
  assert.equal(retained.status, 200);
  assert.deepEqual(retained.body.plans, []);
  assert.deepEqual(retained.body.subscriptions.individual, initial);
  assert.deepEqual((await call(config, owner)).body.billing, { buddySubscriptionsSandbox: true });
  assert.equal((await access(bearer)).tier, 'essential');
  assert.equal((await call(config, bearer)).body.billing, undefined);
  assert.equal((await get(bearer)).status, 404);
  assert.equal((await get(web('dora'))).status, 404);
  assert.equal(await credits(), plan.credits);
  assert.equal((await call(subscriptions, owner, { planId: plan.id })).status, 404);
  const other = (await get(web('caio'))).body;
  assert.deepEqual(other.plans, [plan]);
  assert.deepEqual(other.subscriptions.individual, { status: 'none', canStartCheckout: true, canCancel: false, revision: null });
  assert.equal((await call(cancellation, web('caio'), { kind: 'individual', revision: initial.revision })).status, 409);
  assert.equal(fs.existsSync(cancellations), false);

  await start('2027-01-05', 'caio', '0');
  assert.equal((await access(owner)).tier, 'free');
  assert.equal((await get(web('caio'))).status, 404);
  assert.equal((await call(subscriptions, owner, { planId: plan.id })).status, 404);
  assert.equal((await pay('2027-01-05')).status, 200);
  await eventually(async () => (await access(bearer)).tier === 'essential');
  const renewed = (await get(owner)).body.subscriptions.individual;
  assert.equal(renewed.status, 'active');
  assert.ok(renewed.expiresAt > initial.expiresAt);
  assert.equal((await access(owner)).expiresAt, renewed.expiresAt);
  assert.equal(await credits(), plan.credits);

  const request = { kind: 'individual', revision: renewed.revision };
  assert.equal((await call(cancellation, bearer, request)).status, 404);
  const cancelled = await call(cancellation, owner, request);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.subscriptions.individual.status, 'cancelled');
  assert.equal(cancelled.body.subscriptions.individual.expiresAt, renewed.expiresAt);
  assert.equal((await call(cancellation, owner, request)).status, 200);
  assert.equal(fs.readFileSync(cancellations, 'utf8'), subscriptionId + '\n');
  assert.equal((await access(owner)).tier, 'essential');
  assert.equal(await credits(), plan.credits);

  const suspended = 'evt_renewal_dispute';
  assert.equal((await pay('2027-01-05', { status: 'CHARGEBACK_REQUESTED', event: 'PAYMENT_CHARGEBACK_REQUESTED',
    noticeId: suspended, time: '12:01:00' })).status, 200);
  await eventually(() => inbox().completed.includes(suspended));
  assert.equal((await access(bearer)).tier, 'free');
  assert.equal(await credits(), 0);
  const awaitingDate = 'evt_renewal_restored';
  assert.deepEqual(await pay('2027-01-05', { awaitingPaymentDate: true, event: 'PAYMENT_RESTORED',
    noticeId: awaitingDate, time: '12:02:00' }), { status: 200, body: { ok: true } });
  await eventually(() => retried(awaitingDate));
  assert.equal((await access(bearer)).tier, 'free');

  await stop();
  const renewalPayment = JSON.parse(fs.readFileSync(paymentFile, 'utf8'));
  fs.writeFileSync(paymentFile, JSON.stringify({ ...renewalPayment, paymentDate: renewalPayment.dueDate }));
  await start('2027-01-05', 'caio', '0', 60_000);
  await eventually(() => inbox().completed.includes(awaitingDate));
  assert.equal((await access(bearer)).tier, 'essential');
  assert.equal(await credits(), plan.credits);
  assert.equal((await get(owner)).body.subscriptions.individual.status, 'cancelled');
  assert.equal(fs.readFileSync(cancellations, 'utf8'), subscriptionId + '\n');

  await start('2027-02-05', 'caio', '0');
  assert.equal((await pay('2027-02-05', { awaitingPaymentDate: true })).status, 200);
  await eventually(() => inbox().completed.includes('evt_pay_2027-02-05'));
  assert.equal((await pay('2027-02-05')).status, 200);
  assert.equal((await get(owner)).body.subscriptions.individual.status, 'expired');
  assert.equal((await access(owner)).tier, 'free');
  assert.equal(await credits(), 0);
});
