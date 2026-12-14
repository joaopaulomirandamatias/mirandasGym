import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deriveKey, open } from '../integrations/crypto.js';
import { boundPort, eventually, pendingAsaasEvents } from './helpers.mjs';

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
        return new Response(null, { status: 503 });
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
  const begin = () => call(subscriptions, owner, { planId: plan.id });
  assert.equal((await begin()).status, 503);
  assert.equal((await begin()).body.code, 'billing-checkout-pending');
  const checkout = JSON.parse(fs.readFileSync(checkoutFile, 'utf8'));
  const webhook = '/api/billing/asaas/webhook';
  const activeCheckout = { id: 'evt_active_checkout', event: 'CHECKOUT_CREATED', dateCreated: '2026-12-05T12:00:00',
    checkout: { id: checkoutId, externalReference: checkout.externalReference, status: 'ACTIVE', chargeTypes: ['RECURRENT'] } };
  assert.equal((await call(webhook, { 'asaas-access-token': 'invalid' }, activeCheckout)).status, 401);
  assert.equal((await get(owner)).body.subscriptions.individual.checkoutUrl, undefined);
  const notify = body => call(webhook, { 'asaas-access-token': token }, body);
  const incomplete = { ...activeCheckout, id: 'evt_checkout_without_status', checkout: { ...activeCheckout.checkout, status: undefined } };
  assert.equal((await notify(incomplete)).status, 200);
  await eventually(() => inbox().completed.includes(incomplete.id));
  assert.equal((await get(owner)).body.subscriptions.individual.checkoutUrl, undefined);

  assert.equal((await notify(activeCheckout)).status, 200);
  await eventually(() => inbox().completed.includes(activeCheckout.id));
  await start('2026-12-05', 'ana');
  assert.equal((await notify(activeCheckout)).status, 200);
  const resumed = await begin();
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.subscriptions.individual.status, 'ready');
  assert.equal(resumed.body.subscriptions.individual.checkoutUrl, `https://sandbox.asaas.com/checkoutSession/show?id=${checkoutId}`);
  assert.equal((await get(web('dora'))).status, 404);
  assert.equal((await access(owner)).tier, 'free');
  const unlinked = await pay('2026-12-05', { first: true, awaitingCheckoutLink: true });
  assert.deepEqual(unlinked, { status: 200, body: { ok: true } });
  await eventually(() => retried('evt_pay_2026-12-05'));
  assert.equal((await access(owner)).tier, 'free');
  assert.equal(await credits(), 0);

  const paidCheckout = { id: 'evt_paid_checkout', event: 'CHECKOUT_PAID', dateCreated: '2026-12-05T12:00:00',
    checkout: { id: checkoutId, externalReference: checkout.externalReference, status: 'PAID', chargeTypes: ['RECURRENT'] } };
  const notified = await notify(paidCheckout);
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

function recurringPlansFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-verified-without-provider-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const firstDay = '2026-12-05';
  const plans = [
    { id: 'essencial', kind: 'individual', label: 'Essencial', credits: 0, amountCents: 1990 },
    { id: 'group-paid', kind: 'group', label: 'Grupo', credits: 35, amountCents: 4900 },
  ];
  const provider = path.join(dir, 'provider.mjs');
  const callsFile = path.join(dir, 'provider-calls');
  const ledger = path.join(dir, 'billing', 'buddy-subscriptions-sandbox.json');
  const orders = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).orders;
  const providerCalls = () => fs.readFileSync(callsFile, 'utf8');
  const users = ['ana', 'caio', 'dora', 'admin'].map(id => ({ id, name: id, ...(id === 'admin' ? { admin: true } : {}) }));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  fs.writeFileSync(provider, `
    import assert from 'node:assert/strict';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const dir = process.env.DATA_DIR;
    const plans = ${JSON.stringify(plans)};
    const firstDay = ${JSON.stringify(firstDay)};
    Date.now = () => Date.parse(process.env.FIXTURE_DATE + 'T12:00:00Z');
    const read = name => JSON.parse(readFileSync(path.join(dir, name + '.json'), 'utf8'));
    const write = (name, value) => writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value));
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api-sandbox.asaas.com');
      appendFileSync(path.join(dir, 'provider-calls'), options.method + ' ' + url.pathname + '\\n');
      assert.equal(process.env.FIXTURE_EXPECT_PROVIDER, '1', 'provider used without complete credentials');
      if (options.method === 'POST' && url.pathname === '/v3/checkouts') {
        const checkout = JSON.parse(options.body);
        const plan = plans.find(item => checkout.items[0].value === item.amountCents / 100);
        assert.ok(plan);
        const id = 'checkout_' + plan.kind;
        const subscription = 'sub_' + plan.kind;
        write(subscription, { id: subscription, status: 'ACTIVE', cycle: 'MONTHLY', billingType: 'CREDIT_CARD',
          value: plan.amountCents / 100, externalReference: checkout.externalReference });
        write('payment_' + plan.kind, { id: 'payment_' + plan.kind, subscription, checkoutSession: id,
          externalReference: checkout.externalReference, value: plan.amountCents / 100, status: 'CONFIRMED',
          billingType: 'CREDIT_CARD', paymentDate: firstDay, dueDate: firstDay });
        return Response.json({ id });
      }
      if (options.method === 'GET' && url.pathname === '/v3/payments') {
        const match = /^checkout_(individual|group)$/.exec(url.searchParams.get('checkoutSession'));
        assert.ok(match);
        return Response.json({ data: [read('payment_' + match[1])], hasMore: false });
      }
      if (options.method === 'GET' && /^\\/v3\\/(payments|subscriptions)\\/(payment|sub)_(individual|group|group_renewal)$/.test(url.pathname)) {
        return Response.json(read(url.pathname.split('/').at(-1)));
      }
      throw new Error('Unexpected request in the local Asaas fixture');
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
  async function start(date, { key = false, webhook = false } = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', provider, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
        PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', FIXTURE_DATE: date,
        FIXTURE_EXPECT_PROVIDER: key && webhook ? '1' : '0', BUDDY_ENABLED: '1', OPENAI_API_KEY: 'synthetic-fixture-key',
        BUDBOOST_APP_ACCESS_PILOT: '1', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'ana,caio,dora',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '1', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'ana',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(plans),
        ...(key ? { ASAAS_SANDBOX_API_KEY: 'fixture-key' } : {}),
        ...(webhook ? { ASAAS_SANDBOX_WEBHOOK_TOKEN: token } : {}),
      },
    });
    closed = once(child, 'close');
    let log = '';
    child.stdout.on('data', chunk => log += String(chunk));
    child.stderr.on('data', chunk => log += String(chunk));
    address = 'http://127.0.0.1:' + await boundPort(child, () => log);
  }
  function credential(uid, kind) {
    const payload = `${uid}:${Date.UTC(2027, 1, 1)}:0:${kind}`;
    return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }
  const web = uid => ({ Cookie: `__Host-gymsid=${credential(uid, 'c')}` });
  const device = uid => ({ Authorization: `Bearer ${credential(uid, 'b')}` });
  async function call(method, endpoint, headers = {}, body) {
    const response = await fetch(address + endpoint, { method,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const subscriptions = '/api/billing/buddy/subscriptions';
  const config = headers => call('GET', '/api/config', headers);
  const owner = () => call('GET', subscriptions, web('ana'));
  const buddy = async uid => (await call('GET', '/api/buddy', device(uid))).body;
  const group = body => call('PUT', '/api/admin/buddy/friends', web('admin'), { ownerId: 'ana', ...body });
  const paymentFile = kind => path.join(dir, 'payment_' + kind + '.json');
  const paymentOf = kind => JSON.parse(fs.readFileSync(paymentFile(kind), 'utf8'));
  const notify = (payment, event = 'PAYMENT_CONFIRMED', date = firstDay) => call('POST', '/api/billing/asaas/webhook',
    { 'asaas-access-token': token }, { id: `notice_${payment.subscription}_${event}`, event, dateCreated: date + 'T12:00:00', payment });
  const confirmed = { status: 200, body: { ok: true } };
  const pending = id => pendingAsaasEvents(dir, secret).find(row => row.event.id === id);
  const post = (id, event, resource, payload, dateCreated) => call('POST', '/api/billing/asaas/webhook',
    { 'asaas-access-token': token }, { id, event, dateCreated, [resource]: payload });
  return { dir, ledger, start, stop, orders, providerCalls, firstDay, plans, paymentFile, paymentOf,
    call, web, device, subscriptions, config, owner, buddy, group, notify, confirmed, pending, post };
}

test('verified Essencial and group cycles survive missing provider credentials across API restarts', async t => {
  const { start, stop, ledger, orders, providerCalls, firstDay, plans, paymentFile, paymentOf,
    call, web, device, subscriptions, config, owner, buddy, group, notify, confirmed } = recurringPlansFixture(t);
  await start(firstDay, { key: true, webhook: true });
  const setup = await group({ action: 'start', revision: null, memberIds: ['ana', 'caio'], limit: 0,
    expiresAt: Date.parse(firstDay + 'T14:00:00Z') });
  assert.equal(setup.status, 200);
  const groupRevision = setup.body.group.revision;
  for (const plan of plans) {
    assert.equal((await call('POST', subscriptions, web('ana'), { planId: plan.id })).status, 201);
    assert.deepEqual(await notify(paymentOf(plan.kind)), confirmed);
  }
  await eventually(async () => {
    const { individual, group: paidGroup } = (await owner()).body.subscriptions;
    return individual.status === 'active' && paidGroup.status === 'active';
  });
  const active = (await owner()).body.subscriptions;
  const anchoredId = orders().find(order => order.plan.kind === 'group').groupId;
  assert.ok(anchoredId);
  const paid = (await config(device('ana'))).body.appAccess;
  assert.deepEqual(paid, { userId: 'ana', tier: 'essential', exerciseCatalog: 'full', dailyExerciseLimit: null,
    historyDays: null, expiresAt: active.individual.expiresAt });
  const initialGroup = await buddy('caio');
  assert.equal(initialGroup.funding, 'group');
  assert.equal(initialGroup.credits, plans[1].credits);
  const before = providerCalls();

  for (const [date, credentials] of [['2026-12-06', {}], ['2026-12-07', { key: true }], ['2026-12-08', { webhook: true }]]) {
    await start(date, credentials);
    assert.deepEqual((await config(device('ana'))).body.appAccess, paid);
    assert.equal((await config(device('dora'))).body.appAccess.tier, 'free');
    const member = await buddy('caio');
    assert.equal(member.credits, plans[1].credits);
    assert.equal(member.fundingKey, initialGroup.fundingKey);
    const outside = await buddy('dora');
    assert.equal(outside.credits, 0);
    assert.equal(outside.funding, undefined);
    const account = await owner();
    assert.equal(account.status, 200);
    assert.deepEqual(account.body.plans, []);
    for (const kind of ['individual', 'group']) {
      const order = account.body.subscriptions[kind];
      assert.equal(order.status, 'active');
      assert.equal(order.canCancel, false);
      assert.equal(order.canStartCheckout, false);
      assert.equal(order.checkoutUrl, undefined);
      assert.equal(order.revision, active[kind].revision);
      const cancelled = await call('POST', subscriptions + '/cancel', web('ana'), { kind, revision: order.revision });
      assert.equal(cancelled.status, 503);
      assert.equal(cancelled.body.code, 'billing-provider-unavailable');
    }
    assert.deepEqual((await owner()).body.subscriptions, account.body.subscriptions);
    assert.equal((await call('GET', subscriptions, web('dora'))).status, 404);
    assert.equal((await call('POST', subscriptions, web('ana'), { planId: plans[1].id })).status, 404);
    assert.deepEqual(await group({ action: 'close', revision: groupRevision }).then(res => [res.status, res.body.code]), [409, 'group-billing-active']);
    assert.equal(orders().find(order => order.plan.kind === 'group').groupId, anchoredId);
    assert.equal(providerCalls(), before);
  }

  const workout = (id, date) => ({ id, d: date, entries: ['0025', '0030', '0019'].map(id => ({ id, sets: [{ w: 20, r: 8, done: true }] })) });
  const thirdExerciseAllowed = workout('essential-three', '2026-12-08');
  const written = await call('PUT', '/api/data', device('ana'), { baseRev: 0, state: { workouts: [thirdExerciseAllowed] } });
  assert.equal(written.status, 200);
  assert.equal((await call('GET', '/api/data', device('ana'))).body.state.workouts[0].entries.length, 3);
  assert.equal(providerCalls(), before);

  await start('2026-12-09', { key: true, webhook: true });
  const reversed = { ...paymentOf('group'), status: 'CHARGEBACK_REQUESTED' };
  fs.writeFileSync(paymentFile('group'), JSON.stringify(reversed));
  assert.deepEqual(await notify(reversed, 'PAYMENT_CHARGEBACK_REQUESTED', '2026-12-09'), confirmed);
  await eventually(async () => (await owner()).body.subscriptions.group.status === 'reversed');
  const afterReversal = providerCalls();

  await start('2026-12-10');
  assert.equal((await owner()).body.subscriptions.group.status, 'reversed');
  assert.equal((await buddy('caio')).access, false);
  assert.equal((await buddy('caio')).credits, 0);
  assert.equal((await config(device('ana'))).body.appAccess.tier, 'essential');

  await start('2027-01-06');
  assert.equal((await owner()).body.subscriptions.individual.status, 'expired');
  assert.equal((await config(device('ana'))).body.appAccess.tier, 'free');
  const expired = await call('PUT', '/api/data', device('ana'), { baseRev: written.body.rev, baseWid: written.body.wid,
    state: { workouts: [thirdExerciseAllowed, workout('expired-three', '2027-01-06')] } });
  assert.equal(expired.status, 422);
  assert.equal(expired.body.code, 'workout-daily-limit');
  assert.equal(providerCalls(), afterReversal);

  assert.deepEqual(await call('POST', '/api/account/delete', device('ana'), { name: 'ana' }), confirmed);
  assert.ok(orders().every(order => order.userId !== 'ana' && order.groupId == null));
  assert.equal((await call('GET', '/api/me', device('ana'))).status, 401);
  assert.equal((await buddy('caio')).access, false);
  assert.equal(providerCalls(), afterReversal);

  await stop();
  fs.writeFileSync(ledger, '{damaged fixture');
  await start('2027-01-06');
  const damaged = await config(device('dora'));
  assert.equal(damaged.status, 503);
  assert.equal(damaged.body.code, 'app-access-unavailable');
  assert.equal(providerCalls(), afterReversal);
});

test('a new group cycle waits for canonical reactivation after an inactivation notice outruns the lookup', async t => {
  for (const confirmation of ['observed inactivation', 'verified activation notice']) await t.test(confirmation, async t => {
    const { dir, start, orders, providerCalls, firstDay, plans, paymentFile, paymentOf,
      call, web, subscriptions, owner, buddy, group, notify, confirmed, pending, post } = recurringPlansFixture(t);
    const credentials = { key: true, webhook: true };
    const plan = plans.find(item => item.kind === 'group');
    await start(firstDay, credentials);
    const opened = await group({ action: 'start', revision: null, memberIds: ['ana', 'caio'], limit: 0,
      expiresAt: Date.parse(firstDay + 'T14:00:00Z') });
    assert.equal(opened.status, 200);
    assert.equal((await call('POST', subscriptions, web('ana'), { planId: plan.id })).status, 201);
    const first = paymentOf('group');
    assert.deepEqual(await notify(first), confirmed);
    const initial = await eventually(async () => {
      const member = await buddy('caio');
      return member.credits === plan.credits && member;
    });
    const anchor = orders().find(order => order.plan.kind === 'group').groupId;
    const persisted = () => orders().find(order => order.groupId === anchor);
    const subscriptionFile = path.join(dir, 'sub_group.json');
    const subscribed = JSON.parse(fs.readFileSync(subscriptionFile, 'utf8'));
    const inactive = { ...subscribed, status: 'INACTIVE' };
    const inactivation = (id, status, minute) => post(id, 'SUBSCRIPTION_INACTIVATED', 'subscription', status, `${firstDay}T13:${minute}:00`);
    assert.deepEqual(await inactivation('different-group', { ...inactive, externalReference: 'unrelated-order' }, '00'), confirmed);
    await eventually(() => !pending('different-group'));
    assert.equal((await buddy('caio')).fundingKey, initial.fundingKey);
    assert.deepEqual(await inactivation('inactive-first', inactive, '01'), confirmed);
    await eventually(() => !pending('inactive-first') || pending('inactive-first')?.attempts > 0);
    const inactivationIsPending = !!pending('inactive-first');
    assert.equal((await buddy('caio')).credits, plan.credits);
    assert.equal((await owner()).body.subscriptions.group.status, 'active');

    const renewalDay = '2027-01-05';
    await start(renewalDay, credentials);
    assert.equal((await buddy('caio')).access, false);
    const renewalFile = paymentFile('group_renewal');
    const renewal = { ...first, id: 'payment_group_renewal', checkoutSession: null, status: 'AWAITING_CHARGEBACK_REVERSAL',
      dueDate: renewalDay, paymentDate: renewalDay };
    fs.writeFileSync(renewalFile, JSON.stringify(renewal));
    assert.deepEqual(await post('renewal-contested', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'payment', renewal, renewalDay + 'T10:00:00'), confirmed);
    await eventually(() => persisted().payments.some(payment => payment.id === renewal.id && payment.status === 'suspended'));
    const restored = { ...renewal, status: 'RECEIVED' };
    fs.writeFileSync(renewalFile, JSON.stringify(restored));
    const receipt = () => post('renewal-restored', 'PAYMENT_RECEIVED', 'payment', restored, renewalDay + 'T10:01:00');
    assert.deepEqual(await receipt(), confirmed);
    await eventually(() => !pending('renewal-restored') || pending('renewal-restored')?.attempts > 0);
    assert.equal((await buddy('caio')).credits, 0);
    assert.equal(inactivationIsPending, true);
    assert.ok(pending('renewal-restored')?.attempts > 0);
    assert.equal(persisted().payments.find(payment => payment.id === renewal.id).status, 'suspended');

    if (confirmation === 'observed inactivation') {
      fs.writeFileSync(subscriptionFile, JSON.stringify(inactive));
      assert.deepEqual(await post('renewal-confirmed', 'PAYMENT_CONFIRMED', 'payment', restored, renewalDay + 'T10:02:00'), confirmed);
      await eventually(() => pending('renewal-confirmed')?.attempts > 0);
      assert.equal(persisted().providerInactive, true);
      assert.equal(persisted().inactivationPendingAt, undefined);
      await start('2027-01-06', credentials);
      await eventually(() => !pending('inactive-first') && pending('renewal-restored')?.attempts > 1);
      assert.equal((await buddy('caio')).access, false);
      fs.writeFileSync(subscriptionFile, JSON.stringify(subscribed));
    } else {
      assert.deepEqual(await post('reactivated', 'SUBSCRIPTION_UPDATED', 'subscription', subscribed, renewalDay + 'T11:00:00'), confirmed);
      await eventually(() => !pending('reactivated'));
    }
    await start('2027-01-07', credentials);
    const renewed = await eventually(async () => {
      const member = await buddy('caio');
      return member.credits === plan.credits && !pending('inactive-first') &&
        !pending('renewal-restored') && !pending('renewal-confirmed') && member;
    });
    assert.notEqual(renewed.fundingKey, initial.fundingKey);
    assert.equal((await buddy('dora')).access, false);
    const lookupsAfterRenewal = providerCalls();
    assert.deepEqual(await inactivation('inactive-delivered-late', inactive, '02'), confirmed);
    await eventually(() => !pending('inactive-delivered-late'));
    assert.equal(providerCalls(), lookupsAfterRenewal);
    assert.deepEqual(await receipt(), confirmed);
    assert.equal((await buddy('caio')).fundingKey, renewed.fundingKey);
    assert.deepEqual(persisted().payments.map(({ id, status }) => [id, status]), [[first.id, 'paid'], [renewal.id, 'paid']]);
  });
});
