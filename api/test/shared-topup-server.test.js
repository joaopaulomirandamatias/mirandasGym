import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort, eventually, pendingAsaasEvents } from './helpers.mjs';

const checkouts = [
  { source: 'individual', pix: false }, { source: 'group', pix: false }, { source: 'trainer', pix: false },
  { source: 'individual', pix: true }, { source: 'group', pix: true },
];
for (const { source, pix } of checkouts) test(`HTTP confirms and refunds the original ${source} ${pix ? 'Pix' : 'card'} balance while purchases are paused`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-shared-topup-http-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const group = source === 'group';
  const trainer = source === 'trainer';
  const shared = group || trainer;
  const pack = { id: 'fixture-pack', label: 'Recarga de teste', amountCents: 1500, credits: 10, sources: [source] };
  const users = ['ana', 'caio', 'dora', 'admin'].map(id => ({ id, name: id, admin: id === 'admin' }));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  if (trainer) {
    const startsAt = Date.now() - 60_000;
    const expiresAt = startsAt + 3_600_000;
    fs.writeFileSync(path.join(dir, 'org.json'), JSON.stringify({ v: 1, trainers: [{ userId: 'ana', since: startsAt }],
      grants: [{ id: 'fixture-personal-link', kind: 'trainer', granteeId: 'ana', memberId: 'caio', gymId: null,
        status: 'active', created: startsAt }] }));
    fs.mkdirSync(path.join(dir, 'billing'));
    fs.writeFileSync(path.join(dir, 'billing', 'asaas-sandbox.json'), JSON.stringify({ v: 1, events: [], orders: [{
      id: 'fixture-paid-personal', userId: 'ana', subscriptionId: 'fixture-personal-sub', status: 'active',
      plan: { id: 'personal', seats: 2, buddyCredits: 1, amountCents: 990 },
      payments: [{ id: 'fixture-personal-payment', paid: true, startsAt, expiresAt }],
    }] }));
  }

  const shim = path.join(dir, 'provider.mjs');
  const refunded = path.join(dir, 'provider-refunded');
  const held = path.join(dir, 'provider-hold');
  const checkoutFile = path.join(dir, 'provider-checkout.json');
  const linkReady = path.join(dir, 'provider-link-ready');
  const pixReceived = path.join(dir, 'provider-pix-received');
  const wrongValue = path.join(dir, 'provider-wrong-value');
  const missingValue = path.join(dir, 'provider-missing-value');
  const providerLog = path.join(dir, 'provider-calls');
  const journalFile = path.join(dir, 'billing', 'buddy-topups-sandbox.json');
  fs.writeFileSync(shim, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    const [checkoutFile, linkReady, refunded, held, pixReceived, wrongValue, missingValue] =
      ${JSON.stringify([checkoutFile, linkReady, refunded, held, pixReceived, wrongValue, missingValue])};
    const realNow = Date.now;
    Date.now = () => realNow() + Number(process.env.FIXTURE_CLOCK_ADVANCE);
    globalThis.fetch = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in checkout fixture.');
      appendFileSync(${JSON.stringify(providerLog)}, opts.method + ' ' + parsed.pathname + '\\n');
      if (parsed.pathname === '/v3/checkouts' && opts.method === 'POST') {
        const checkout = JSON.parse(opts.body);
        const methods = process.env.ASAAS_BUDDY_TOPUPS_SANDBOX_PIX === '1' ? 'CREDIT_CARD,PIX' : 'CREDIT_CARD';
        const callbackUrl = ${JSON.stringify(origin + '/#/buddy/credits')};
        if (checkout.chargeTypes.join() !== 'DETACHED' || checkout.billingTypes.join() !== methods ||
            checkout.items[0].value !== ${pack.amountCents / 100} || checkout.subscription ||
            ['successUrl', 'cancelUrl', 'expiredUrl'].some(key => checkout.callback[key] !== callbackUrl)) {
          throw Error('Checkout mismatch.');
        }
        writeFileSync(checkoutFile, JSON.stringify(checkout), { flag: 'wx' });
        if (${source === 'individual'}) return new Response(null, { status: 503 });
        return Response.json({ id: 'checkout_shared_test' });
      }
      const checkout = JSON.parse(readFileSync(checkoutFile, 'utf8'));
      const usesPix = checkout.billingTypes.includes('PIX');
      const reversed = existsSync(refunded);
      const payment = { id: 'pay_shared_test',
        status: reversed ? 'REFUNDED' : existsSync(held) ? 'AWAITING_CHARGEBACK_REVERSAL' :
          usesPix && existsSync(pixReceived) ? 'RECEIVED' : 'CONFIRMED',
        checkoutSession: existsSync(linkReady) ? 'checkout_shared_test' : null, externalReference: checkout.externalReference,
        value: existsSync(missingValue) ? null : ${pack.amountCents / 100} + (existsSync(wrongValue) ? 1 : 0),
        billingType: usesPix ? 'PIX' : 'CREDIT_CARD',
        refunds: reversed ? [{ status: 'DONE', value: ${pack.amountCents / 100} }] : null };
      if (parsed.pathname === '/v3/payments' && opts.method === 'GET' &&
          parsed.searchParams.get('checkoutSession') === 'checkout_shared_test') {
        return Response.json({ data: payment.checkoutSession ? [payment] : [], hasMore: false });
      }
      if (parsed.pathname === '/v3/payments/pay_shared_test' && opts.method === 'GET' && payment) return Response.json(payment);
      throw Error('Unexpected fixture request.');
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
  async function start(enabled, accounts = 'ana,caio', { key = true, webhookToken = true, clockAdvance = 0, pixEnabled = false } = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', shim, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', ADMIN_UIDS: '',
        FIXTURE_CLOCK_ADVANCE: String(clockAdvance),
        TRAINERS: trainer ? 'on' : 'off', BUDDY_ENABLED: '1', OPENAI_API_KEY: 'synthetic-key-unused',
        ...(trainer ? { ASAAS_PERSONAL_SANDBOX: '0', ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'ana,caio' } : {}),
        ASAAS_BUDDY_TOPUPS_SANDBOX: enabled, ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: accounts,
        ...(pixEnabled ? { ASAAS_BUDDY_TOPUPS_SANDBOX_PIX: '1' } : {}),
        ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([pack]), ...(key ? { ASAAS_SANDBOX_API_KEY: 'synthetic-key-unused' } : {}),
        ...(webhookToken ? { ASAAS_SANDBOX_WEBHOOK_TOKEN: token } : {}) },
    });
    closed = once(child, 'close');
    let logs = '';
    child.stderr.on('data', data => { logs += data; });
    address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  }

  async function call(endpoint, { uid, method = 'GET', body, headers, native = false } = {}) {
    const payload = `${uid}:${Date.now() + 60_000}:0:${native ? 'b' : 'c'}`;
    const signed = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
    const auth = native ? { Authorization: `Bearer ${signed}` } : { Cookie: `__Host-gymsid=${signed}` };
    const response = await fetch(address + endpoint, { method, body: body && JSON.stringify(body),
      headers: { Origin: origin, 'Content-Type': 'application/json',
        ...(uid ? auth : {}), ...headers } });
    return { status: response.status, body: await response.json() };
  }

  await start('1', undefined, { pixEnabled: pix });
  let groupRevision;
  if (group) {
    const started = await call('/api/admin/buddy/friends', { uid: 'admin', method: 'PUT',
      body: { ownerId: 'ana', revision: null, action: 'start', limit: 1, expiresAt: Date.now() + 3_600_000,
        memberIds: ['ana', 'caio', 'dora'] } });
    assert.equal(started.status, 200);
    groupRevision = started.body.group.revision;
  } else if (!trainer) {
    assert.equal((await call('/api/admin/buddy/access', { uid: 'admin', method: 'POST',
      body: { userId: 'ana', plan: 'buddy', credits: 1 } })).status, 200);
  }
  const owner = { uid: 'ana' };
  const base = '/api/billing/buddy/topups';
  const catalog = await call(base, owner);
  assert.equal(catalog.status, 200);
  const buy = shared ? { source, targetKey: catalog.body.destinations[0].targetKey, packId: pack.id } :
    { packId: pack.id, billingTypes: [pix ? 'BOLETO' : 'PIX'] };
  const purchase = () => call(base, { ...owner, method: 'POST', body: buy });
  const webhook = '/api/billing/asaas/webhook';
  const signedEvent = body => call(webhook, { method: 'POST', body, headers: { 'asaas-access-token': token } });
  const initialMethods = pix ? ['CREDIT_CARD', 'PIX'] : ['CREDIT_CARD'];
  let created = await purchase();
  const upstream = JSON.parse(fs.readFileSync(checkoutFile, 'utf8'));
  assert.deepEqual(upstream.billingTypes, initialMethods);
  assert.deepEqual(JSON.parse(fs.readFileSync(journalFile, 'utf8')).orders[0].billingTypes, initialMethods);
  if (shared) assert.equal(created.status, 201);
  else {
    assert.equal(created.status, 503);
    assert.equal((await call(base, owner)).body.checkout.status, 'creating');
    assert.equal((await purchase()).status, 409);
    const resumed = { id: 'evt_fixture_checkout_created', event: 'CHECKOUT_CREATED',
      checkout: { id: 'checkout_shared_test', status: 'ACTIVE', externalReference: upstream.externalReference, chargeTypes: ['DETACHED'] } };
    assert.equal((await call(webhook, { method: 'POST', body: resumed })).status, 401);
    assert.deepEqual(await signedEvent(resumed), { status: 200, body: { ok: true } });
    await eventually(async () => (await call(base, owner)).body.checkout.status === 'ready');
    if (!pix) {
      // Orders written before the method field was introduced remain card-only.
      await stop();
      const legacy = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
      delete legacy.orders[0].billingTypes;
      fs.writeFileSync(journalFile, JSON.stringify(legacy));
    }
    // Reopen both a legacy card order after enabling Pix and a Pix order after disabling it.
    await start('1', undefined, { pixEnabled: !pix });
    assert.deepEqual(await signedEvent(resumed), { status: 200, body: { ok: true } });
    created = await purchase();
    assert.equal(created.status, 200);
    assert.equal(created.body.checkout.url, 'https://sandbox.asaas.com/checkoutSession/show?id=checkout_shared_test');
    assert.equal(fs.readFileSync(providerLog, 'utf8').trim(), 'POST /v3/checkouts');
  }
  assert.equal(created.body.checkout.status, 'ready');
  assert.equal(created.body.checkout.source, shared ? source : undefined);
  assert.equal(created.body.checkout.scopeId, undefined);

  const funding = async (uid = owner.uid) => (await call('/api/buddy', { uid })).body.fundingOptions.find(item => item.source === source);
  const retried = (id, attempts = 1) => pendingAsaasEvents(dir, secret).some(row => row.event.id === id && row.attempts >= attempts);
  const paid = { id: 'evt_fixture_paid', event: pix ? 'PAYMENT_RECEIVED' : 'PAYMENT_CONFIRMED',
    payment: { id: 'pay_shared_test', checkoutSession: 'checkout_shared_test' } };
  const paidCheckout = { id: 'evt_fixture_checkout_paid', event: 'CHECKOUT_PAID',
    checkout: { id: 'checkout_shared_test', status: 'PAID', chargeTypes: ['DETACHED'] } };
  const providerCalls = () => fs.readFileSync(providerLog, 'utf8');
  const journal = () => fs.readFileSync(journalFile);
  async function assertGroupLocked() {
    const close = await call('/api/admin/buddy/friends', { uid: 'admin', method: 'PUT',
      body: { ownerId: 'ana', revision: groupRevision, action: 'close' } });
    assert.equal(close.status, 409);
    assert.equal(close.body.code, 'group-topups-active');
  }
  async function assertUnavailable(checkout) {
    assert.equal((await purchase()).status, 404);
    const local = await call(base, owner);
    assert.equal(local.status, 200);
    assert.equal(local.body.providerAvailable, false);
    assert.deepEqual(local.body.packs, []);
    assert.equal(local.body.destinations, undefined);
    assert.equal(local.body.canStartCheckout, false);
    const { url, ...expected } = checkout;
    assert.deepEqual(local.body.checkout, expected);
    assert.equal((await call(base, { uid: 'caio' })).status, 404);
    assert.equal((await call(base, { ...owner, native: true })).status, 404);
    const account = (await call('/api/buddy', owner)).body;
    assert.equal(account.topupOrderAvailable, true);
    assert.equal(account.topupSources, undefined);
    assert.equal((await call('/api/buddy', { uid: 'caio' })).body.topupOrderAvailable, undefined);
  }
  assert.equal((await call(webhook, { method: 'POST', body: paid })).status, 401);
  const beforePause = providerCalls();
  const readyJournal = journal();
  await start('0', 'ana,caio', { key: false, webhookToken: false });
  await assertUnavailable(created.body.checkout);
  assert.equal((await signedEvent(paid)).status, 404);
  assert.equal((await funding()).credits, 1);
  if (group) await assertGroupLocked();
  assert.deepEqual(journal(), readyJournal);
  assert.equal(providerCalls(), beforePause);
  await start('0');
  assert.equal((await purchase()).status, 404);
  const paused = await call(base, owner);
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.body.packs, []);
  assert.equal(paused.body.canStartCheckout, false);
  assert.equal(paused.body.checkout.url, undefined);
  assert.equal(paused.body.checkout.packLabel, pack.label);
  assert.equal((await call(base, { uid: 'caio' })).status, 404);
  const account = (await call('/api/buddy', owner)).body;
  assert.equal(account.topupOrderAvailable, true);
  assert.equal(account.topupSources, undefined);
  assert.equal((await call('/api/buddy', { uid: 'caio' })).body.topupOrderAvailable, undefined);
  assert.equal((await funding()).credits, 1);
  if (pix) {
    fs.writeFileSync(linkReady, '');
    fs.writeFileSync(pixReceived, '');
    fs.writeFileSync(wrongValue, '');
    const divergent = { ...paid, id: 'evt_fixture_wrong_amount' };
    assert.equal((await signedEvent(divergent)).status, 200);
    await eventually(() => JSON.parse(journal()).events.includes(divergent.id));
    assert.equal((await call(base, owner)).body.checkout.status, 'review');
    assert.equal((await funding()).credits, 1);
    fs.unlinkSync(wrongValue);
    fs.unlinkSync(pixReceived);
    fs.unlinkSync(linkReady);
  }
  const amountDelayed = group && !pix;
  if (amountDelayed) {
    fs.writeFileSync(linkReady, '');
    fs.writeFileSync(missingValue, '');
  }
  assert.deepEqual(await signedEvent(paid), { status: 200, body: { ok: true } });
  await eventually(() => retried(paid.id));
  assert.deepEqual(await signedEvent(paidCheckout), { status: 200, body: { ok: true } });
  await eventually(() => retried(paidCheckout.id));
  assert.equal((await call(base, owner)).body.checkout.status, pix ? 'review' : 'pending');
  assert.equal((await funding()).credits, 1);

  if (amountDelayed) fs.unlinkSync(missingValue);
  fs.writeFileSync(linkReady, '');
  if (pix) {
    // The paid notices have arrived. A canonical CONFIRMED Pix still cannot grant credits.
    await start('0', undefined, { clockAdvance: 6_000 });
    await eventually(() => retried(paid.id, 2));
    assert.equal((await call(base, owner)).body.checkout.status, 'review');
    assert.equal((await funding()).credits, 1);
    fs.writeFileSync(pixReceived, '');
  }
  await start('0', undefined, { clockAdvance: pix ? 30_000 : 0 });
  await eventually(async () => (await call(base, owner)).body.checkout.status === 'paid');
  assert.equal((await funding()).credits, 11);
  assert.equal((await call(base, { uid: 'caio' })).status, 404);
  assert.equal((await signedEvent(paid)).status, 200);
  assert.equal((await signedEvent(paid)).status, 200);
  assert.equal((await signedEvent(paidCheckout)).status, 200);
  assert.equal((await call(base, owner)).body.checkout.status, 'paid');
  assert.equal((await funding()).credits, 11);

  const originalFunding = await funding();
  const memberFunding = shared ? await funding('caio') : null;
  const paidOrder = (await call(base, owner)).body.checkout;
  const paidJournal = journal();
  const beforePartial = providerCalls();
  // Both partially configured shapes must keep the verified order and its original wallet.
  await start('0', 'ana,caio', { key: !shared, webhookToken: shared });
  await assertUnavailable(paidOrder);
  assert.deepEqual(await funding(), originalFunding);
  if (shared) {
    assert.equal(memberFunding.extraCredits, 10);
    assert.deepEqual(await funding('caio'), memberFunding);
    assert.equal((await funding('dora'))?.extraCredits, undefined);
    assert.equal((await funding()).extraCredits, 10);
  }
  if (group) {
    assert.equal((await funding('dora')).credits, 1);
    await assertGroupLocked();
  }
  assert.deepEqual(journal(), paidJournal);
  assert.equal(providerCalls(), beforePartial);
  await start('0', 'ana');
  assert.equal((await call(base, owner)).body.providerAvailable, true);
  assert.deepEqual(await funding(), originalFunding);
  if (group) await assertGroupLocked();
  if (shared) {
    assert.equal((await funding('caio')).credits, 1);
    assert.equal((await funding('caio')).extraCredits, undefined);
  }

  if (group && !pix) {
    fs.writeFileSync(held, '');
    const reported = Date.now();
    const notice = (id, event, time) => ({ ...paid, id, event, dateCreated: new Date(time).toISOString().slice(0, 19) });
    const hold = notice('evt_fixture_chargeback_hold', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL', reported);
    assert.equal((await signedEvent(hold)).status, 200);
    await eventually(async () => (await call(base, owner)).body.checkout.status === 'suspended');
    const restored = notice('evt_fixture_chargeback_restored', 'PAYMENT_RECEIVED', reported + 1_000);
    assert.equal((await signedEvent(restored)).status, 200);
    await eventually(() => retried(restored.id));
    assert.equal((await funding()).extraCredits, 0);

    fs.unlinkSync(held);
    await start('0', 'ana', { clockAdvance: 6_000 });
    await eventually(async () => (await call(base, owner)).body.checkout.status === 'paid');
    assert.deepEqual(await funding(), originalFunding);
    assert.equal((await signedEvent(restored)).status, 200);
    assert.deepEqual(await funding(), originalFunding);
  }

  fs.writeFileSync(refunded, '');
  const refund = { id: 'evt_fixture_refund', event: 'PAYMENT_REFUNDED', payment: { id: 'pay_shared_test' } };
  assert.equal((await signedEvent(refund)).status, 200);
  assert.equal((await signedEvent(refund)).status, 200);
  await eventually(async () => (await call(base, owner)).body.checkout.status === 'refunded');
  assert.equal((await funding()).credits, 1);
  await start('1');
  assert.equal((await call(base, owner)).body.checkout.status, 'refunded');
  assert.equal((await funding()).credits, 1);
  assert.equal(providerCalls().split('\n').filter(line => line === 'POST /v3/checkouts').length, 1);
});

test('after disabling the pilot, deleting an account still closes and reconciles its known checkout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-shared-topup-closure-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const id = 'buddy_topup_removed_fixture';
  const checkoutId = 'checkout_removed_fixture';
  const paymentId = 'pay_removed_fixture';
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const users = [{ id: 'admin', name: 'Admin', admin: true }, { id: 'ana', name: 'Ana' }];
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  fs.mkdirSync(path.join(dir, 'billing'));
  const file = path.join(dir, 'billing', 'buddy-topups-sandbox.json');
  fs.writeFileSync(file, JSON.stringify({ v: 1, events: [], orders: [
    { id, userId: 'ana', status: 'ready', checkoutId, checkoutUntil: Date.now() + 60_000,
      checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=checkout_removed_fixture',
      pack: { id: 'private', label: 'Private fixture', credits: 10, amountCents: 1500 }, target: { source: 'group', scopeId: 'private' } }
  ] }));

  const shim = path.join(dir, 'provider.mjs');
  fs.writeFileSync(shim, `
    const [checkoutId, orderId, paymentId] = ${JSON.stringify([checkoutId, id, paymentId])};
    const payment = { id: paymentId, externalReference: orderId, checkoutSession: checkoutId,
      status: 'CONFIRMED', value: 15, billingType: 'CREDIT_CARD' };
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in checkout fixture.');
      if (options.method === 'POST' && parsed.pathname === '/v3/checkouts/' + checkoutId + '/cancel') {
        return Response.json({ id: checkoutId, status: 'CANCELED' });
      }
      if (options.method === 'GET' && parsed.pathname === '/v3/payments' && parsed.searchParams.get('checkoutSession') === checkoutId) {
        return Response.json({ data: [payment], hasMore: false });
      }
      if (options.method === 'GET' && parsed.pathname === '/v3/payments/' + paymentId) return Response.json(payment);
      throw Error('Unexpected fixture request.');
    };
  `);
  const child = spawn(process.execPath, ['--import', shim, 'server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', ADMIN_UIDS: '',
      TRAINERS: 'off', BUDDY_ENABLED: '0', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', ASAAS_PERSONAL_SPLIT_SANDBOX: '0',
      ASAAS_SANDBOX_API_KEY: 'synthetic-key-unused', ASAAS_SANDBOX_WEBHOOK_TOKEN: token },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let logs = '';
  child.stderr.on('data', data => { logs += data; });
  const address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  const payload = `admin:${Date.now() + 60_000}:0`;
  const signed = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  const post = (endpoint, body, headers) => fetch(address + endpoint, { method: 'POST', body: JSON.stringify(body),
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers } });
  const orders = () => JSON.parse(fs.readFileSync(file, 'utf8')).orders;

  assert.equal((await post('/api/admin/user/delete', { id: 'ana' }, { Cookie: `__Host-gymsid=${signed}` })).status, 200);
  await eventually(() => orders()[0]?.status === 'cancelled');
  assert.deepEqual(orders(), [{ id, removed: true, amountCents: 1500, status: 'cancelled', checkoutId }]);
  const paid = { id: 'evt_removed_checkout', event: 'CHECKOUT_PAID', checkout: { id: checkoutId, status: 'PAID', chargeTypes: ['DETACHED'] } };
  const confirmed = { id: 'evt_removed_confirmed', event: 'PAYMENT_CONFIRMED', payment: { id: paymentId } };
  for (const event of [paid, paid, confirmed, confirmed]) {
    assert.equal((await post('/api/billing/asaas/webhook', event, { 'asaas-access-token': token })).status, 200);
  }
  await eventually(() => orders()[0]?.status === 'payment-review');
  assert.deepEqual(orders(), [{ id, removed: true, amountCents: 1500, status: 'payment-review', checkoutId, paymentId }]);
});
