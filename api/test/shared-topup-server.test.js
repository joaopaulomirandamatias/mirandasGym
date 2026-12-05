import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { boundPort } from './helpers.mjs';

test('the HTTP checkout and verified Asaas webhook grant and refund group credits once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-shared-topup-http-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  const pack = { id: 'group-test', label: 'Recarga de grupo', amountCents: 1500, credits: 10, sources: ['group'] };
  const users = [{ id: 'ana', name: 'Ana' }, { id: 'admin', name: 'Admin', admin: true }];
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));

  const shim = path.join(dir, 'provider.mjs');
  const refunded = path.join(dir, 'provider-refunded');
  fs.writeFileSync(shim, `
    import { existsSync } from 'node:fs';
    let checkout;
    globalThis.fetch = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in checkout fixture.');
      if (parsed.pathname === '/v3/checkouts' && opts.method === 'POST') {
        checkout = JSON.parse(opts.body);
        if (checkout.chargeTypes.join() !== 'DETACHED' || checkout.billingTypes.join() !== 'CREDIT_CARD' ||
            checkout.items[0].value !== ${pack.amountCents / 100}) throw Error('Checkout mismatch.');
        return Response.json({ id: 'checkout_shared_test' });
      }
      const refunded = existsSync(${JSON.stringify(refunded)});
      const payment = checkout && { id: 'pay_shared_test', status: refunded ? 'REFUNDED' : 'CONFIRMED',
        checkoutSession: 'checkout_shared_test', externalReference: checkout.externalReference,
        value: ${pack.amountCents / 100}, billingType: 'CREDIT_CARD',
        refunds: refunded ? [{ status: 'DONE', value: ${pack.amountCents / 100} }] : null };
      if (parsed.pathname === '/v3/payments' && opts.method === 'GET' &&
          parsed.searchParams.get('checkoutSession') === 'checkout_shared_test') {
        return Response.json({ data: payment ? [payment] : [], hasMore: false });
      }
      if (parsed.pathname === '/v3/payments/pay_shared_test' && opts.method === 'GET' && payment) return Response.json(payment);
      throw Error('Unexpected fixture request.');
    };
  `);
  const child = spawn(process.execPath, ['--import', shim, 'server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', ADMIN_UIDS: '',
      TRAINERS: 'off', BUDDY_ENABLED: '1', OPENAI_API_KEY: 'synthetic-key-unused', ASAAS_PERSONAL_SANDBOX: '0',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', ASAAS_PERSONAL_SPLIT_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '1',
      ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'ana', ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([pack]),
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

  async function call(endpoint, { uid, method = 'GET', body, headers } = {}) {
    const payload = `${uid}:${Date.now() + 60_000}:0`;
    const signed = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
    const response = await fetch(address + endpoint, { method, body: body && JSON.stringify(body),
      headers: { Origin: origin, 'Content-Type': 'application/json',
        ...(uid ? { Cookie: `__Host-gymsid=${signed}` } : {}), ...headers } });
    return { status: response.status, body: await response.json() };
  }

  const started = await call('/api/admin/buddy/friends', { uid: 'admin', method: 'PUT',
    body: { ownerId: 'ana', revision: null, action: 'start', limit: 1, expiresAt: Date.now() + 60_000, memberIds: ['ana'] } });
  assert.equal(started.status, 200);
  const owner = { uid: 'ana' };
  const base = '/api/billing/buddy/topups';
  const catalog = await call(base, owner);
  assert.equal(catalog.status, 200);
  const [{ source, targetKey }] = catalog.body.destinations;
  const created = await call(base, { ...owner, method: 'POST', body: { source, targetKey, packId: pack.id } });
  assert.equal(created.status, 201);
  assert.equal(created.body.checkout.status, 'ready');
  assert.equal(created.body.checkout.source, 'group');
  assert.equal(created.body.checkout.scopeId, undefined);

  const groupCredits = async () => (await call('/api/buddy', owner)).body.fundingOptions.find(item => item.source === 'group').credits;
  const webhook = '/api/billing/asaas/webhook';
  const signedEvent = body => call(webhook, { method: 'POST', body, headers: { 'asaas-access-token': token } });
  const paid = { id: 'evt_group_paid', event: 'CHECKOUT_PAID',
    checkout: { id: 'checkout_shared_test', status: 'PAID', chargeTypes: ['DETACHED'] } };
  assert.equal((await call(webhook, { method: 'POST', body: paid })).status, 401);
  assert.equal(await groupCredits(), 1);
  assert.equal((await signedEvent(paid)).status, 200);
  assert.equal((await signedEvent(paid)).status, 200);
  assert.equal((await call(base, owner)).body.checkout.status, 'paid');
  assert.equal(await groupCredits(), 11);

  fs.writeFileSync(refunded, '');
  const refund = { id: 'evt_group_refund', event: 'PAYMENT_REFUNDED', payment: { id: 'pay_shared_test' } };
  assert.equal((await signedEvent(refund)).status, 200);
  assert.equal((await signedEvent(refund)).status, 200);
  assert.equal((await call(base, owner)).body.checkout.status, 'refunded');
  assert.equal(await groupCredits(), 1);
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
  for (let attempts = 0; attempts < 50 && orders()[0]?.status === 'closing'; attempts++) await delay(20);
  assert.deepEqual(orders(), [{ id, removed: true, amountCents: 1500, status: 'cancelled', checkoutId }]);
  const paid = { id: 'evt_removed_checkout', event: 'CHECKOUT_PAID', checkout: { id: checkoutId, status: 'PAID', chargeTypes: ['DETACHED'] } };
  const confirmed = { id: 'evt_removed_confirmed', event: 'PAYMENT_CONFIRMED', payment: { id: paymentId } };
  for (const event of [paid, paid, confirmed, confirmed]) {
    assert.equal((await post('/api/billing/asaas/webhook', event, { 'asaas-access-token': token })).status, 200);
  }
  assert.deepEqual(orders(), [{ id, removed: true, amountCents: 1500, status: 'payment-review', checkoutId, paymentId }]);
});
