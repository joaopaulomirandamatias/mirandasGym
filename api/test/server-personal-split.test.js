import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://budboost.test';
const BASE = '/api/billing/personal-split';
const WEBHOOK = '/api/billing/asaas/webhook';
const issuer = '00000000-0000-4000-8000-000000000001';
const walletId = '00000000-0000-4000-8000-000000000002';
const offer = { id: 'mensal', trainerId: 'trainer', learnerId: 'student', label: 'Treino mensal',
  amountCents: 10000, customerId: 'cus_test', walletId, percentualValue: 50 };
const token = 'synthetic-asaas-webhook-test-token';

test('real HTTP routing uses cookie eligibility, active private scope and the shared authenticated Sandbox webhook', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-split-server-'));
  const secret = randomBytes(32).toString('hex');
  const put = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  put('db.json', { users: ['trainer', 'student', 'unlinked', 'other'].map(id => ({ id, name: id })), creds: [], subs: [], invites: [] });
  put('org.json', { v: 1, trainers: [{ userId: 'trainer', since: 1 }],
    grants: [{ id: 'gr_active', memberId: 'student', granteeId: 'trainer', kind: 'trainer', gymId: null,
      status: 'active', scopes: { metrics: 'none', plans: 'none' } }] });

  const shim = path.join(dir, 'provider.mjs');
  fs.writeFileSync(shim, `
    let checkout;
    const walletId = ${JSON.stringify(walletId)};
    const customer = 'cus_test';
    const rule = { walletId, percentualValue: 50 };
    globalThis.fetch = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in Personal split fixture.');
      if (parsed.pathname === '/v3/wallets/' && opts.method === 'GET') {
        return Response.json({ data: [{ id: ${JSON.stringify(issuer)} }], hasMore: false });
      }
      if (parsed.pathname === '/v3/checkouts' && opts.method === 'POST') {
        checkout = JSON.parse(opts.body);
        if (checkout.customer !== customer || checkout.chargeTypes.join() !== 'RECURRENT' ||
            checkout.items[0].value !== 100 || checkout.splits.length !== 1 ||
            checkout.splits[0].walletId !== walletId || checkout.splits[0].percentualValue !== 50) throw Error('Checkout mismatch.');
        return Response.json({ id: 'checkout_test' });
      }
      const payment = checkout && { id: 'pay_test', status: 'RECEIVED', subscription: 'sub_test', customer,
        checkoutSession: 'checkout_test', externalReference: checkout.externalReference, value: 100,
        netValue: 96, dueDate: checkout.subscription.nextDueDate, billingType: 'CREDIT_CARD', refunds: null,
        split: [{ ...rule, id: 'split_test', totalValue: 48, status: 'DONE' }] };
      if (parsed.pathname === '/v3/payments' && parsed.searchParams.get('checkoutSession') === 'checkout_test') {
        return Response.json({ data: payment ? [payment] : [], hasMore: false });
      }
      if (parsed.pathname === '/v3/payments/pay_test' && payment) return Response.json(payment);
      if (parsed.pathname === '/v3/subscriptions/sub_test' && opts.method === 'GET') {
        return Response.json({ id: 'sub_test', value: 100, status: 'ACTIVE', billingType: 'CREDIT_CARD',
          customer, cycle: 'MONTHLY', externalReference: checkout.externalReference, split: [rule] });
      }
      return new Response('', { status: 404 });
    };
  `);
  const child = spawn(process.execPath, ['--import', shim, 'server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', TRAINERS: 'on',
      BUDDY_ENABLED: '0', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0',
      ASAAS_PERSONAL_SPLIT_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'sandbox-test-fixture',
      ASAAS_SANDBOX_WEBHOOK_TOKEN: token, ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
      ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify([offer,
        { ...offer, id: 'without-link', learnerId: 'unlinked', customerId: 'cus_unlinked' }]) },
  });
  let log = '';
  child.stderr.on('data', data => { log += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await boundPort(child, () => log);
  const mint = uid => {
    const payload = `${uid}:${Date.now() + 60_000}:0`;
    return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  };
  const call = async (uid, route, body, extra = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: body ? 'POST' : 'GET', headers: { Origin: ORIGIN, 'Content-Type': 'application/json',
        ...(uid ? { Cookie: 'gymsid=' + mint(uid) } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('other', '/api/config')).body.billing, undefined);
  assert.equal((await call('student', '/api/config')).body.billing.personalSplitSandbox, true);
  assert.equal((await call(null, BASE, null, { Authorization: 'Bearer ' + mint('student') })).status, 404);
  assert.deepEqual((await call('unlinked', BASE)).body.offers, []);
  assert.equal((await call('unlinked', BASE + '/checkout', { offerId: 'without-link' })).status, 404);
  const created = await call('student', BASE + '/checkout', { offerId: 'mensal' });
  assert.equal(created.status, 201);
  assert.equal(created.body.orders[0].status, 'ready');
  const id = created.body.orders[0].id;
  const event = { id: 'evt_real_http_test', event: 'CHECKOUT_PAID',
    checkout: { id: 'checkout_test', status: 'PAID', externalReference: id, chargeTypes: ['RECURRENT'] } };
  assert.equal((await call(null, WEBHOOK, event)).status, 401);
  assert.deepEqual((await call('trainer', BASE + '/statement')).body.entries, []);
  assert.equal((await call(null, WEBHOOK, event, { 'asaas-access-token': token })).status, 200);
  assert.equal((await call('student', BASE)).body.orders[0].status, 'active');
  const statement = (await call('trainer', BASE + '/statement')).body.entries;
  assert.equal(statement.length, 1);
  assert.equal(statement[0].trainerNetCents, 4800);
  assert.equal((await call('student', BASE + '/statement')).status, 404);
});
