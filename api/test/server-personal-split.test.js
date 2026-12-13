import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { boundPort, eventually, pendingAsaasEvents } from './helpers.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://budboost.test';
const BASE = '/api/billing/personal-split';
const WEBHOOK = '/api/billing/asaas/webhook';
const issuer = '00000000-0000-4000-8000-000000000001';
const walletId = '00000000-0000-4000-8000-000000000002';
const splitId = '00000000-0000-4000-8000-000000000003';
const offer = { id: 'mensal', trainerId: 'trainer', learnerId: 'student', label: 'Treino mensal',
  amountCents: 10000, customerId: 'cus_test', walletId, percentualValue: 50 };
const nextOffer = { ...offer, id: 'nova', trainerId: 'other-trainer', learnerId: 'other-student', customerId: 'cus_other',
  walletId: '00000000-0000-4000-8000-000000000004' };
const token = 'synthetic-asaas-webhook-test-token';

test('Personal split keeps browser-scoped orders, retryable events and the trainer ledger across checkout pauses', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-split-server-'));
  const secret = randomBytes(32).toString('hex');
  const put = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const users = ['trainer', 'student', 'other-trainer', 'other-student', 'unlinked', 'other'];
  put('db.json', { users: users.map(id => ({ id, name: id })), creds: [], subs: [], invites: [] });
  put('org.json', { v: 1, trainers: ['trainer', 'other-trainer'].map(userId => ({ userId, since: 1 })),
    grants: [offer, nextOffer].map(item => ({ id: 'gr_' + item.id, memberId: item.learnerId, granteeId: item.trainerId,
      kind: 'trainer', gymId: null, status: 'active', scopes: { metrics: 'none', plans: 'none' } })) });

  const shim = path.join(dir, 'provider.mjs');
  const checkoutFile = path.join(dir, 'provider-checkout.json');
  const linkReady = path.join(dir, 'provider-link-ready');
  const cancellations = path.join(dir, 'provider-cancellations');
  fs.writeFileSync(shim, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    const [checkoutFile, linkReady, cancellations, splitId] = ${JSON.stringify([checkoutFile, linkReady, cancellations, splitId])};
    const walletId = ${JSON.stringify(walletId)};
    const customer = 'cus_test';
    const rule = { walletId, percentualValue: 50 };
    Date.now = () => Date.parse(process.env.FIXTURE_DATE + 'T12:00:00Z');
    globalThis.fetch = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api-sandbox.asaas.com') throw Error('Network disabled in Personal split fixture.');
      if (parsed.pathname === '/v3/wallets/' && opts.method === 'GET') {
        return Response.json({ data: [{ id: ${JSON.stringify(issuer)} }], hasMore: false });
      }
      if (parsed.pathname === '/v3/checkouts' && opts.method === 'POST') {
        const checkout = JSON.parse(opts.body);
        if (checkout.customer !== customer || checkout.chargeTypes.join() !== 'RECURRENT' ||
            checkout.items[0].value !== 100 || checkout.splits.length !== 1 ||
            checkout.splits[0].walletId !== walletId || checkout.splits[0].percentualValue !== 50) throw Error('Checkout mismatch.');
        writeFileSync(checkoutFile, JSON.stringify(checkout), { flag: 'wx' });
        return Response.json({ id: 'checkout_test' });
      }
      const checkout = JSON.parse(readFileSync(checkoutFile, 'utf8'));
      const payment = { id: 'pay_test', status: 'RECEIVED', subscription: 'sub_test', customer,
        checkoutSession: existsSync(linkReady) ? 'checkout_test' : null, externalReference: checkout.externalReference, value: 100,
        netValue: 96, dueDate: checkout.subscription.nextDueDate, billingType: 'CREDIT_CARD', refunds: null,
        split: [{ ...rule, id: splitId, totalValue: 48, status: 'DONE' }] };
      if (parsed.pathname === '/v3/payments' && parsed.searchParams.get('checkoutSession') === 'checkout_test') {
        return Response.json({ data: payment.checkoutSession ? [payment] : [], hasMore: false });
      }
      if (parsed.pathname === '/v3/payments/pay_test') return Response.json(payment);
      if (parsed.pathname === '/v3/payments/pay_renewal') return Response.json({ ...payment, id: 'pay_renewal',
        checkoutSession: null, dueDate: '2027-02-20' });
      if (parsed.pathname === '/v3/subscriptions/sub_test' && opts.method === 'GET') {
        return Response.json({ id: 'sub_test', value: 100, status: 'ACTIVE', billingType: 'CREDIT_CARD',
          customer, cycle: 'MONTHLY', externalReference: checkout.externalReference, split: [rule] });
      }
      if (parsed.pathname === '/v3/subscriptions/sub_test' && opts.method === 'DELETE') {
        appendFileSync(cancellations, 'sub_test\\n');
        return Response.json({ id: 'sub_test', deleted: true });
      }
      return new Response('', { status: 404 });
    };
  `);
  let child, closed, port;
  async function stop() {
    if (!child) return;
    child.kill();
    await closed;
    child = null;
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function start(date, offers, enabled = '1', credentials = true) {
    await stop();
    child = spawn(process.execPath, ['--import', shim, 'server.js'], {
      cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', TRAINERS: 'on', FIXTURE_DATE: date,
        ASAAS_PERSONAL_SPLIT_SANDBOX: enabled, ASAAS_SANDBOX_API_KEY: credentials ? 'sandbox-test-fixture' : '',
        ASAAS_SANDBOX_WEBHOOK_TOKEN: token, ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
        ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify(offers) },
    });
    closed = once(child, 'close');
    let log = '';
    child.stdout.on('data', data => { log += data; });
    child.stderr.on('data', data => { log += data; });
    port = await boundPort(child, () => log);
  }
  const mint = (uid, kind) => {
    const payload = `${uid}:${Date.UTC(2027, 2, 1)}:0${kind ? ':' + kind : ''}`;
    return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  };
  const call = async (uid, route, body, extra = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: body ? 'POST' : 'GET', headers: { Origin: ORIGIN, 'Content-Type': 'application/json',
        ...(uid ? { Cookie: 'gymsid=' + mint(uid) } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const signedWebhook = event => call(null, WEBHOOK, event, { 'asaas-access-token': token });
  const statementOf = trainer => call(trainer, BASE + '/statement');
  const buy = (uid, offerId = offer.id) => call(uid, BASE + '/checkout', { offerId });
  const pairedSession = mint('student', 'b');
  const bearer = { Authorization: 'Bearer ' + pairedSession };
  const pairedCookie = { Cookie: '__Host-gymsid=' + pairedSession };
  await start('2027-01-20', [offer, nextOffer], '0');
  assert.equal((await call('student', BASE)).status, 404);
  assert.equal((await call('student', '/api/config')).body.billing, undefined);

  await start('2027-01-20', [offer, { ...offer, id: 'without-link', learnerId: 'unlinked', customerId: 'cus_unlinked' }]);
  assert.equal((await call('other', '/api/config')).body.billing, undefined);
  assert.equal((await call('student', '/api/config')).body.billing.personalSplitSandbox, true);
  assert.equal((await call(null, BASE, null, bearer)).status, 404);
  assert.equal((await call(null, BASE, null, pairedCookie)).status, 404);
  assert.equal((await call(null, '/api/config', null, pairedCookie)).body.billing, undefined);
  assert.equal((await call(null, BASE, null, { Cookie: '__Host-gymsid=' + mint('student', 'c') })).status, 200);
  assert.deepEqual((await call('unlinked', BASE)).body.offers, []);
  assert.equal((await buy('unlinked', 'without-link')).status, 404);
  const created = await buy('student');
  assert.equal(created.status, 201);
  assert.equal(created.body.orders[0].status, 'ready');
  const { checkoutUrl, ...order } = created.body.orders[0];
  const { id } = order;
  assert.ok(checkoutUrl);

  await start('2027-01-20', [nextOffer]);
  const retained = (await call('student', BASE)).body;
  assert.deepEqual(retained.offers, []);
  assert.deepEqual(retained.orders, [order]);
  assert.equal((await call('student', '/api/config')).body.billing.personalSplitSandbox, true);
  assert.equal((await call(null, '/api/config', null, bearer)).body.billing, undefined);
  assert.equal((await buy('student')).status, 404);
  assert.equal((await buy('student', nextOffer.id)).status, 404);
  const eligible = (await call('other-student', BASE)).body;
  assert.equal(eligible.offers[0].id, nextOffer.id);
  assert.deepEqual(eligible.orders, []);
  assert.equal((await call('other-student', BASE + '/cancel', { orderId: id })).status, 404);

  const event = { id: 'evt_real_http_test', event: 'PAYMENT_SPLIT_DONE', additionalInfo: { splitId },
    payment: { id: 'pay_test', subscription: 'sub_test', checkoutSession: 'checkout_test', externalReference: id } };
  assert.equal((await call(null, WEBHOOK, event)).status, 401);
  const needsLink = await signedWebhook(event);
  assert.deepEqual(needsLink, { status: 200, body: { ok: true } });
  await eventually(() => pendingAsaasEvents(dir, secret).some(row => row.event.id === event.id && row.attempts > 0));
  assert.deepEqual((await statementOf('trainer')).body.entries, []);
  assert.equal((await call('student', BASE)).body.orders[0].status, 'review');
  fs.writeFileSync(linkReady, '');
  await start('2027-01-20', [nextOffer], '0');
  let recovered = await statementOf('trainer');
  for (let attempts = 0; attempts < 50 && !recovered.body.entries?.length; attempts++) {
    await delay(15);
    recovered = await statementOf('trainer');
  }
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.entries.map(entry => [entry.paymentId, entry.trainerNetCents]), [['pay_test', 4800]]);
  assert.equal((await signedWebhook(event)).status, 200);
  assert.equal((await signedWebhook(event)).status, 200);
  assert.equal((await signedWebhook({ id: 'evt_checkout_after_split', event: 'CHECKOUT_PAID',
    checkout: { id: 'checkout_test', status: 'PAID', externalReference: id, chargeTypes: ['RECURRENT'] } })).status, 200);
  assert.equal((await call('student', BASE)).body.orders[0].status, 'active');
  const statement = (await statementOf('trainer')).body.entries;
  assert.equal(statement.length, 1);
  assert.equal(statement[0].trainerNetCents, 4800);
  assert.equal((await statementOf('student')).status, 404);
  assert.equal((await statementOf('other-trainer')).status, 404);

  await start('2027-02-20', [nextOffer], '0');
  assert.equal((await call('student', '/api/config')).body.billing.personalSplitSandbox, true);
  assert.equal((await call('trainer', '/api/config')).body.billing.personalSplitSandbox, true);
  assert.equal((await call('other-student', BASE)).status, 404);
  assert.equal((await buy('student')).status, 404);
  assert.equal((await call(null, BASE, null, bearer)).status, 404);
  assert.deepEqual((await statementOf('trainer')).body.entries, statement);
  const renewal = { id: 'evt_recurring_after_pause', event: 'PAYMENT_RECEIVED',
    payment: { id: 'pay_renewal', subscription: 'sub_test' } };
  assert.equal((await signedWebhook(renewal)).status, 200);
  assert.equal((await signedWebhook(renewal)).status, 200);
  const charges = await eventually(async () => {
    const entries = (await statementOf('trainer')).body.entries;
    return entries.length === 2 && entries;
  });
  assert.deepEqual(charges.map(item => [item.paymentId, item.trainerNetCents]), [['pay_renewal', 4800], ['pay_test', 4800]]);

  const cancel = uid => call(uid, BASE + '/cancel', { orderId: id });
  assert.equal((await cancel('trainer')).status, 404);
  assert.equal((await cancel('other-student')).status, 404);
  assert.equal(fs.existsSync(cancellations), false);
  assert.equal((await cancel('student')).body.orders[0].status, 'cancelled');
  assert.equal((await cancel('student')).body.orders[0].status, 'cancelled');
  assert.equal(fs.readFileSync(cancellations, 'utf8'), 'sub_test\n');
  assert.deepEqual((await statementOf('trainer')).body.entries, charges);

  await start('2027-02-20', [nextOffer], '0', false);
  assert.equal((await call('student', BASE)).status, 404);
  assert.equal((await statementOf('trainer')).status, 404);
});
