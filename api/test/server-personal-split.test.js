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
const privateNames = { trainer: 'Nome reservado do personal', student: 'Nome reservado da aluna' };

for (const deleted of [null, 'student', 'trainer']) test(deleted
  ? `deleting the ${deleted} during a Personal split provider pause keeps the charge and removes the identity`
  : 'Personal split keeps browser-scoped orders, retryable events and the trainer ledger across checkout pauses', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-split-server-'));
  const secret = randomBytes(32).toString('hex');
  const put = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const users = ['trainer', 'student', 'other-trainer', 'other-student', 'unlinked', 'other'];
  put('db.json', { users: users.map(id => ({ id, name: privateNames[id] || id })), creds: [], subs: [], invites: [] });
  put('org.json', { v: 1, trainers: ['trainer', 'other-trainer'].map(userId => ({ userId, since: 1 })),
    grants: [offer, nextOffer].map(item => ({ id: 'gr_' + item.id, memberId: item.learnerId, granteeId: item.trainerId,
      kind: 'trainer', gymId: null, status: 'active', scopes: { metrics: 'none', plans: 'none' } })) });

  const shim = path.join(dir, 'provider.mjs');
  const checkoutFile = path.join(dir, 'provider-checkout.json');
  const linkReady = path.join(dir, 'provider-link-ready');
  const cancellations = path.join(dir, 'provider-cancellations');
  const providerLog = path.join(dir, 'provider-calls');
  const lookupUnavailable = path.join(dir, 'provider-lookup-unavailable');
  const refundConfirmed = path.join(dir, 'provider-refund-confirmed');
  const renewalRefundFile = 'provider-renewal-refund.json';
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
      appendFileSync(${JSON.stringify(providerLog)}, opts.method + ' ' + parsed.pathname + '\\n');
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
      if (parsed.pathname === '/v3/payments/pay_test') {
        if (existsSync(${JSON.stringify(lookupUnavailable)})) return new Response(null, { status: 503 });
        if (existsSync(${JSON.stringify(refundConfirmed)})) return Response.json({ ...payment, status: 'REFUNDED',
          split: [{ ...payment.split[0], status: 'REFUNDED' }],
          refunds: [{ status: 'DONE', value: 100, refundedSplits: [{ id: splitId, value: 48, done: true }] }] });
        return Response.json(payment);
      }
      if (parsed.pathname === '/v3/payments/pay_renewal') {
        const renewalSplitId = 'split_renewal';
        const renewal = { ...payment, id: 'pay_renewal', checkoutSession: null, dueDate: '2027-02-20',
          split: [{ ...payment.split[0], id: renewalSplitId }] };
        const refundFile = ${JSON.stringify(path.join(dir, renewalRefundFile))};
        if (!existsSync(refundFile)) return Response.json(renewal);
        const { done } = JSON.parse(readFileSync(refundFile, 'utf8'));
        return Response.json({ ...renewal, status: 'PARTIALLY_REFUNDED',
          refunds: [{ status: 'DONE', value: 20, refundedSplits: [{ id: renewalSplitId, value: 10, done }] }] });
      }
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
  async function start(date, offers, enabled = '1', { key = true, webhookToken = true } = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', shim, 'server.js'], {
      cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', TRAINERS: 'on', FIXTURE_DATE: date,
        ASAAS_PERSONAL_SPLIT_SANDBOX: enabled, ...(key ? { ASAAS_SANDBOX_API_KEY: 'sandbox-test-fixture' } : {}),
        ...(webhookToken ? { ASAAS_SANDBOX_WEBHOOK_TOKEN: token } : {}), ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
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
  const providerCalls = () => fs.readFileSync(providerLog, 'utf8');
  const journal = () => fs.readFileSync(path.join(dir, 'billing', 'personal-split-orders-sandbox.json'));
  const ledger = () => fs.readFileSync(path.join(dir, 'billing', 'personal-split-ledger-sandbox.json'));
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

  const cancel = uid => call(uid, BASE + '/cancel', { orderId: id });
  const event = { id: 'evt_real_http_test', event: 'PAYMENT_SPLIT_DONE', additionalInfo: { splitId },
    payment: { id: 'pay_test', subscription: 'sub_test', checkoutSession: 'checkout_test', externalReference: id } };
  async function assertNoProvider(expectedOrder, entries, active) {
    const own = await call('student', BASE);
    assert.equal(own.status, 200);
    assert.equal(own.body.providerAvailable, false);
    assert.deepEqual(own.body.offers, []);
    assert.deepEqual(own.body.orders, [{ ...expectedOrder, canCancel: false }]);
    assert.equal((await call('other-student', BASE)).status, 404);
    assert.equal((await call(null, BASE, null, bearer)).status, 404);
    assert.equal((await call(null, BASE, null, pairedCookie)).status, 404);
    assert.equal((await statementOf('other-trainer')).status, 404);
    assert.equal((await call(null, BASE + '/statement', null, { Authorization: `Bearer ${mint('trainer', 'b')}` })).status, 404);
    assert.equal((await buy('student')).status, 404);
    const statement = await statementOf('trainer');
    assert.equal(statement.status, 200);
    assert.equal(statement.body.providerAvailable, false);
    assert.deepEqual(statement.body.entries, entries);
    const denied = await cancel('student');
    assert.equal(denied.status, active ? 503 : 200);
    if (active) assert.equal(denied.body.code, 'billing-provider-unavailable');
    assert.equal((await cancel('other-student')).status, 404);
  }

  if (deleted) {
    fs.writeFileSync(linkReady, '');
    assert.deepEqual(await signedWebhook(event), { status: 200, body: { ok: true } });
    await eventually(async () => (await statementOf('trainer')).body.entries?.[0]?.trainerNetCents === 4800);

    fs.writeFileSync(lookupUnavailable, '');
    const reversal = { id: 'evt_refund_pending_deletion', event: 'PAYMENT_REFUNDED', dateCreated: '2027-01-20 13:00:00',
      payment: { id: 'pay_test', subscription: 'sub_test', externalReference: id } };
    assert.deepEqual(await signedWebhook(reversal), { status: 200, body: { ok: true } });
    await eventually(() => pendingAsaasEvents(dir, secret).some(row => row.event.id === reversal.id && row.attempts > 0));
    const heldEntries = (await statementOf('trainer')).body.entries;
    assert.equal(heldEntries[0].trainerNetCents, null);
    assert.equal(heldEntries[0].issuerNetCents, null);
    assert.ok(heldEntries[0].issues.includes('verification-pending'));
    const heldOrder = (await call('student', BASE)).body.orders[0];
    assert.equal(heldOrder.status, 'review');
    const before = providerCalls();
    const settled = ledger();
    const heldJournal = journal();
    await start('2027-01-20', [offer, nextOffer], '1', { key: false, webhookToken: false });
    await assertNoProvider(heldOrder, heldEntries, true);
    assert.deepEqual(journal(), heldJournal);
    assert.deepEqual(ledger(), settled);
    assert.equal(providerCalls(), before);

    assert.deepEqual(await call(null, '/api/account/delete', { name: privateNames[deleted] },
      { Authorization: 'Bearer ' + mint(deleted, 'b') }), { status: 200, body: { ok: true } });
    assert.equal((await call(deleted, '/api/me')).status, 401);
    const deletedKey = deleted === 'student' ? 'learner' : 'trainer';
    const savedOrder = () => JSON.parse(journal()).orders.find(row => row.id === id);
    const assertRedactedOrder = () => {
      const saved = savedOrder();
      assert.equal(saved[deletedKey + 'Id'], null);
      assert.equal(saved[deletedKey + 'Name'], undefined);
      assert.equal(saved.linkId, undefined);
      assert.equal(saved.checkoutUrl, undefined);
      assert.equal(saved.checkoutId, 'checkout_test');
      assert.equal(saved.subscriptionId, 'sub_test');
      assert.equal(saved.initialPaymentId, 'pay_test');
      assert.equal(saved[deleted === 'student' ? 'trainerId' : 'learnerId'], deleted === 'student' ? 'trainer' : 'student');
    };
    const assertRedactedView = async (providerAvailable, pending) => {
      const response = deleted === 'student' ? await statementOf('trainer') : await call('student', BASE);
      assert.equal(response.status, 200);
      assert.equal(response.body.providerAvailable, providerAvailable);
      assert.doesNotMatch(JSON.stringify(response.body), new RegExp(`"${deleted}"|${privateNames[deleted]}`));
      if (deleted === 'student') {
        const [charge] = response.body.entries;
        assert.equal(charge.learnerName, 'Conta indisponível');
        assert.equal(charge.paymentId, 'pay_test');
        if (pending) {
          assert.equal(charge.trainerNetCents, null);
          assert.equal(charge.issuerNetCents, null);
          assert.ok(charge.issues.includes('verification-pending'));
        } else assert.equal(charge.trainerNetCents, 0);
      } else {
        assert.equal(response.body.orders[0].trainerName, 'Conta indisponível');
        assert.equal(response.body.orders[0].status, providerAvailable ? 'cancelled' : 'cancelling');
        assert.equal(response.body.orders[0].checkoutUrl, undefined);
      }
    };
    assertRedactedOrder();
    assert.equal(savedOrder().cancelRequested, true);
    assert.deepEqual(ledger(), settled);
    await assertRedactedView(false, true);
    assert.equal(providerCalls(), before);
    assert.equal(fs.existsSync(cancellations), false);

    await start('2027-01-21', [nextOffer], '0');
    await eventually(() => savedOrder().cancelled === true);
    assertRedactedOrder();
    assert.equal(fs.readFileSync(cancellations, 'utf8'), 'sub_test\n');
    await assertRedactedView(true, true);
    assert.equal((await call(deleted, BASE)).status, 404);

    fs.unlinkSync(lookupUnavailable);
    fs.writeFileSync(refundConfirmed, '');
    await start('2027-01-22', [nextOffer], '0');
    await eventually(() => JSON.parse(ledger()).charges.pay_test.status === 'REFUNDED');
    assertRedactedOrder();
    await assertRedactedView(true, false);
    assert.equal(fs.readFileSync(cancellations, 'utf8'), 'sub_test\n');
    return;
  } else {
    const readyJournal = journal();
    const before = providerCalls();
    await start('2027-01-20', [offer, nextOffer], '1', { key: false });
    await assertNoProvider(order, [], true);
    assert.deepEqual(journal(), readyJournal);
    assert.equal(providerCalls(), before);
    await start('2027-01-20', [offer]);
    assert.deepEqual((await call('student', BASE)).body.orders, [created.body.orders[0]]);
    assert.equal(providerCalls(), before);
    assert.equal(fs.existsSync(cancellations), false);
  }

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

  await eventually(() => !pendingAsaasEvents(dir, secret).some(row => row.event.id === 'evt_checkout_after_split'));
  const paidOrder = (await call('student', BASE)).body.orders[0];
  const paidJournal = journal();
  const paidLedger = ledger();
  const paidCalls = providerCalls();
  await start('2027-01-21', [nextOffer], '1', { webhookToken: false });
  await assertNoProvider(paidOrder, statement, true);
  assert.deepEqual(journal(), paidJournal);
  assert.deepEqual(ledger(), paidLedger);
  assert.equal(providerCalls(), paidCalls);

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
  const settled = await eventually(async () => {
    const entries = (await statementOf('trainer')).body.entries;
    return entries.length === 2 && entries;
  });
  assert.deepEqual(settled.map(item => [item.paymentId, item.trainerNetCents]), [['pay_renewal', 4800], ['pay_test', 4800]]);

  put(renewalRefundFile, { done: false });
  const recurringRefund = { id: 'evt_recurring_split_refund', event: 'PAYMENT_PARTIALLY_REFUNDED', dateCreated: '2027-02-20 13:00:00',
    payment: { id: 'pay_renewal', subscription: 'sub_test', refunds: [{ status: 'DONE', value: 20 }] } };
  assert.deepEqual(await signedWebhook(recurringRefund), { status: 200, body: { ok: true } });
  await eventually(() => pendingAsaasEvents(dir, secret).some(row => row.event.id === recurringRefund.id && row.attempts > 0));
  const held = (await statementOf('trainer')).body.entries;
  assert.equal(held[0].trainerNetCents, null);
  assert.ok(held[0].issues.includes('verification-pending'));
  assert.deepEqual(held[1], settled[1]);

  put(renewalRefundFile, { done: true });
  await start('2027-02-21', [nextOffer], '0');
  const charges = await eventually(async () => {
    const entries = (await statementOf('trainer')).body.entries;
    return entries[0]?.trainerNetCents === 3800 && entries;
  });
  assert.equal(charges[0].issuerNetCents, 3800);
  assert.deepEqual(charges[0].issues, []);
  assert.deepEqual(charges[1], settled[1]);
  assert.deepEqual(await signedWebhook(recurringRefund), { status: 200, body: { ok: true } });
  assert.deepEqual((await statementOf('trainer')).body.entries, charges);

  assert.equal((await cancel('trainer')).status, 404);
  assert.equal((await cancel('other-student')).status, 404);
  assert.equal(fs.existsSync(cancellations), false);
  assert.equal((await cancel('student')).body.orders[0].status, 'cancelled');
  assert.equal((await cancel('student')).body.orders[0].status, 'cancelled');
  assert.equal(fs.readFileSync(cancellations, 'utf8'), 'sub_test\n');
  assert.deepEqual((await statementOf('trainer')).body.entries, charges);

  const terminalOrder = (await call('student', BASE)).body.orders[0];
  const terminalJournal = journal();
  const terminalLedger = ledger();
  const terminalCalls = providerCalls();
  await start('2027-02-21', [nextOffer], '0', { key: false, webhookToken: false });
  await assertNoProvider(terminalOrder, charges, false);
  assert.deepEqual(journal(), terminalJournal);
  assert.deepEqual(ledger(), terminalLedger);
  assert.equal(providerCalls(), terminalCalls);
});
