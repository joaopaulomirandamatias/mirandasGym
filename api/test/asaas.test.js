import test from 'node:test';
import assert from 'node:assert/strict';
import { AsaasError, createAsaasSandbox, normalizeAsaasWebhook } from '../billing/asaas.js';

const sandbox = 'https://api-sandbox.asaas.com/v3';
const hosted = 'https://sandbox.asaas.com/checkoutSession/show';
const checkoutId = '2bd251f0-09b2-44ff-8a0c-a5cb29e5bbda';
const apiKey = 'test_asaas_sandbox_key';
const webhookToken = 'fixture-asaas-webhook-secret-12345';
const callback = {
  successUrl: 'https://budboost.example/#/billing?return=success',
  cancelUrl: 'https://budboost.example/#/billing?return=canceled',
  expiredUrl: 'https://budboost.example/#/billing?return=expired',
};
const order = { kind: 'subscription', name: 'BudBoost Personal', reference: 'order_example', amountCents: 1999, callback };
const rawPayment = {
  id: 'pay_123', status: 'CONFIRMED', billingType: 'CREDIT_CARD', value: 19.99,
  checkoutSession: checkoutId, subscription: 'sub_123', externalReference: null,
  dueDate: '2026-12-06', originalDueDate: '2026-12-05', paymentDate: '2026-12-05', deleted: false,
  customer: 'cus_123', creditCard: { creditCardToken: 'card-fixture' },
};
const rawSubscription = {
  id: 'sub_123', status: 'INACTIVE', value: 19.99, nextDueDate: '2027-01-05',
  cycle: 'MONTHLY', deleted: false, billingType: 'CREDIT_CARD', externalReference: null, customer: 'cus_123',
};

function fakeProvider(handler, settings) {
  const calls = [];
  const adapter = createAsaasSandbox({
    apiKey, webhookToken, now: () => Date.parse('2026-12-05T01:00:00Z'),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const output = await handler(url, options);
      return output instanceof Response ? output : Response.json(output);
    },
    ...settings,
  });
  return { adapter, calls };
}

test('creates a monthly card checkout entirely on the Sandbox with the original order reference', async () => {
  const { adapter, calls } = fakeProvider(() => ({ id: checkoutId, link: `${hosted}/${checkoutId}` }));
  assert.deepEqual(await adapter.createCheckout(order), { id: checkoutId, url: `${hosted}/${checkoutId}` });
  const [{ url, options }] = calls;
  assert.equal(url, `${sandbox}/checkouts`);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options.headers, {
    accept: 'application/json', access_token: apiKey, 'user-agent': 'BudBoost', 'content-type': 'application/json',
  });
  assert.deepEqual(JSON.parse(options.body), {
    billingTypes: ['CREDIT_CARD'], chargeTypes: ['RECURRENT'], minutesToExpire: 30,
    externalReference: 'order_example', callback,
    items: [{ name: 'BudBoost Personal', description: 'BudBoost Personal', quantity: 1, value: 19.99 }],
    // At 01:00 UTC it is still the previous day in São Paulo.
    subscription: { cycle: 'MONTHLY', nextDueDate: '2026-12-04' },
  });
});

test('creates a single charge for top-ups and only returns a Sandbox URL for that checkout', async () => {
  for (const link of [undefined, 'https://asaas.com/checkoutSession/show', `${hosted}/some_other_id`, `https://sandbox.asaas.com.evil.test/checkoutSession/show?id=${checkoutId}`, `https://sandbox.asaas.com@evil.test/checkoutSession/show?id=${checkoutId}`]) {
    const { adapter, calls } = fakeProvider(() => ({ id: checkoutId, link }));
    const checkout = await adapter.createCheckout({ ...order, kind: 'topup', description: 'Créditos Buddy', minutesToExpire: 10 });
    assert.deepEqual(checkout, { id: checkoutId, url: `${hosted}?id=${checkoutId}` });
    const request = JSON.parse(calls[0].options.body);
    assert.deepEqual(request.chargeTypes, ['DETACHED']);
    assert.equal(request.items[0].description, 'Créditos Buddy');
    assert.equal('subscription' in request, false);
    assert.equal('customerData' in request, false);
  }
});

test('offers Pix and card together only on the detached checkout', async () => {
  const { adapter, calls } = fakeProvider(() => ({ id: checkoutId }));
  const topup = { ...order, kind: 'topup', minutesToExpire: 20, billingTypes: ['CREDIT_CARD', 'PIX'] };
  assert.equal((await adapter.createCheckout(topup)).id, checkoutId);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    billingTypes: ['CREDIT_CARD', 'PIX'], chargeTypes: ['DETACHED'], minutesToExpire: 20,
    externalReference: order.reference, callback,
    items: [{ name: order.name, description: order.name, quantity: 1, value: 19.99 }],
  });
  for (const billingTypes of [[], ['BOLETO'], ['PIX', 'PIX'], 'PIX']) {
    await assert.rejects(adapter.createCheckout({ ...topup, billingTypes }), { code: 'asaas-invalid-request' });
  }
  await assert.rejects(adapter.createCheckout({ ...topup, kind: 'subscription' }), { code: 'asaas-invalid-request' });
  assert.equal(calls.length, 1);
});

test('keeps the full checkout label in its description and fits the provider text limits', async () => {
  const { adapter, calls } = fakeProvider((_url, options) => {
    const [item] = JSON.parse(options.body).items;
    if (item.name.length > 30 || item.description.length > 150) return Response.json({}, { status: 400 });
    return { id: checkoutId };
  });
  const label = 'Acompanhamento mensal do Personal';
  await adapter.createCheckout({ ...order, name: label });
  await adapter.createCheckout({ ...order, name: label, description: 'Rotina e revisão semanal. '.repeat(9) });
  const grapheme = '👩🏽‍💻';
  await adapter.createCheckout({ ...order, name: 'A'.repeat(27) + grapheme + 'B' });
  await adapter.createCheckout({ ...order, name: 'A'.repeat(30), description: 'B'.repeat(150) });
  const [defaultText, detailed, unicode, exact] = calls.map(({ options }) => JSON.parse(options.body).items[0]);
  assert.equal(defaultText.name, 'Acompanhamento mensal do…');
  assert.equal(defaultText.description, label);
  assert.equal(detailed.name, defaultText.name);
  assert.ok(detailed.description.startsWith(`${label} · Rotina e revisão semanal.`));
  assert.ok(detailed.description.endsWith('…'));
  assert.equal(unicode.name, 'A'.repeat(27) + '…');
  assert.ok(unicode.description.includes(grapheme));
  assert.deepEqual([exact.name, exact.description], ['A'.repeat(30), 'B'.repeat(150)]);
});

test('rejects invalid checkout input before using the network', async () => {
  const { adapter, calls } = fakeProvider(() => ({}));
  for (const patch of [
    { kind: 'other' }, { reference: '\n' }, { amountCents: -1 }, { amountCents: '1999' }, { amountCents: 19.99 },
    { minutesToExpire: 9 }, { minutesToExpire: 1441 }, { nextDueDate: '2026-02-30' }, { name: '' },
    { callback: { ...callback, cancelUrl: 'http://budboost.example/' } },
    { callback: { ...callback, successUrl: 'https://bob:password@budboost.example/' } },
  ]) {
    await assert.rejects(adapter.createCheckout({ ...order, ...patch }), { name: 'AsaasError', code: 'asaas-invalid-request', status: 400 });
  }
  await assert.rejects(adapter.lookupPayment('../subscriptions/sub_123'), { code: 'asaas-invalid-request' });
  await assert.rejects(adapter.listCheckoutPayments(`${checkoutId}&status=RECEIVED`), { code: 'asaas-invalid-request' });
  assert.equal(calls.length, 0);
});

test('authenticates the webhook using the exact configured header value', () => {
  const { adapter } = fakeProvider(() => ({}));
  assert.equal(adapter.verifyWebhookToken(webhookToken), true);
  for (const token of [webhookToken.toUpperCase(), apiKey, '', ' ' + webhookToken, [webhookToken], `${webhookToken}, ${webhookToken}`, undefined, 'x'.repeat(5000)]) {
    assert.equal(adapter.verifyWebhookToken(token), false);
  }
  assert.equal(createAsaasSandbox().verifyWebhookToken(''), false);
  assert.equal(createAsaasSandbox().verifyWebhookToken(webhookToken), false);
});

test('normalizes only supported event data, including official ids and inactive/deleted subscription events', () => {
  const id = 'evt_6561b631fa5580caadd00bbe3b858607&9193';
  assert.deepEqual(normalizeAsaasWebhook({ id, event: 'CHECKOUT_PAID', checkout: {
    id: checkoutId, status: 'PAID', externalReference: 'order_example', chargeTypes: ['RECURRENT', null],
    link: null, subscription: { cycle: 'MONTHLY' }, customerData: { secret: true },
  } }), { id, type: 'CHECKOUT_PAID', checkout: { id: checkoutId, status: 'PAID', reference: 'order_example', chargeTypes: ['RECURRENT'] } });
  for (const type of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']) {
    const event = normalizeAsaasWebhook({ id, event: type, payment: rawPayment });
    assert.equal(event.type, type);
    assert.deepEqual(event.payment, {
      id: 'pay_123', status: 'CONFIRMED', billingType: 'CREDIT_CARD', amountCents: 1999,
      refundedAmountCents: 0, refundPending: false, refundsValid: true, detached: false,
      reference: null, checkoutId, subscriptionId: 'sub_123', dueDate: '2026-12-06', originalDueDate: '2026-12-05', paymentDate: '2026-12-05', deleted: false,
    });
  }
  for (const type of ['SUBSCRIPTION_INACTIVATED', 'SUBSCRIPTION_DELETED', 'SUBSCRIPTION_SPLIT_DISABLED']) {
    const event = normalizeAsaasWebhook({ id, event: type, subscription: { ...rawSubscription, deleted: type.endsWith('DELETED') } });
    assert.deepEqual(event.subscription, {
      id: 'sub_123', status: 'INACTIVE', amountCents: 1999, reference: null,
      nextDueDate: '2027-01-05', cycle: 'MONTHLY', billingType: 'CREDIT_CARD', deleted: type.endsWith('DELETED'),
    });
  }
  assert.equal(normalizeAsaasWebhook({ id, event: 'TRANSFER_DONE' }), null);
  assert.throws(() => normalizeAsaasWebhook({ id, event: 'CHECKOUT_PAID' }), { code: 'asaas-invalid-event', status: 400 });
  assert.throws(() => normalizeAsaasWebhook({ id: '/bad', event: 'PAYMENT_CONFIRMED', payment: rawPayment }), { code: 'asaas-invalid-event' });
  assert.throws(() => normalizeAsaasWebhook({ id, event: 'PAYMENT_CONFIRMED', payment: [] }), { code: 'asaas-invalid-event' });
  assert.throws(() => normalizeAsaasWebhook(null), { code: 'asaas-invalid-event' });
});

test('payment list is scoped to its matching checkout and lookups authorize GETs server to server', async () => {
  const { adapter, calls } = fakeProvider(url => {
    const path = new URL(url).pathname;
    if (path === '/v3/payments') {
      return { data: [rawPayment, { ...rawPayment, id: 'pay_incomplete', status: null },
        { ...rawPayment, id: 'pay_stranger', checkoutSession: 'different' },
        { ...rawPayment, id: 'pay_unattributed', checkoutSession: null }, null], hasMore: false };
    }
    if (path === '/v3/payments/pay_123') return rawPayment;
    if (path === '/v3/subscriptions/sub_123') return rawSubscription;
    return new Response(null, { status: 404 });
  });
  const payments = await adapter.listCheckoutPayments(checkoutId);
  assert.deepEqual(payments.map(item => [item.id, item.status]), [['pay_123', 'CONFIRMED'], ['pay_incomplete', null]]);
  assert.equal(payments[0].subscriptionId, 'sub_123');
  assert.deepEqual(await adapter.lookupPayment('pay_123'), payments[0]);
  assert.equal((await adapter.lookupSubscription('sub_123')).status, 'INACTIVE');
  assert.equal(await adapter.lookupPayment('pay_missing'), null);
  assert.equal(await adapter.lookupSubscription('sub_missing'), null);
  assert.equal(calls[0].url, `${sandbox}/payments?checkoutSession=${checkoutId}&limit=10`);
  for (const { url, options } of calls) {
    assert.ok(url.startsWith(`${sandbox}/`));
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.access_token, apiKey);
    assert.equal('body' in options, false);
  }
});

test('payment lookups and webhooks distinguish an absent optional link from a malformed ID', async () => {
  for (const [details, invalid] of [
    [{ checkoutSession: undefined, subscription: null }, undefined],
    [{ checkoutSession: 'malformed/checkout' }, true],
    [{ subscription: 'malformed/subscription' }, true],
  ]) {
    const raw = { ...rawPayment, ...details };
    const { adapter, calls } = fakeProvider(() => raw);
    const payment = await adapter.lookupPayment(raw.id);
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(payment.invalidLink, invalid);
    assert.deepEqual(normalizeAsaasWebhook({ id: 'evt_links', event: 'PAYMENT_RECEIVED', payment: raw }).payment, payment);
  }
});

test('preserves installment presence even when the payment is also linked to a subscription', async () => {
  for (const installment of [undefined, null, 'ins_fixture', 'malformed/id']) {
    const raw = { ...rawPayment, installment };
    const { adapter } = fakeProvider(() => raw);
    const payment = await adapter.lookupPayment(raw.id);
    assert.equal(payment.installmentLinked, installment == null ? undefined : true);
    assert.equal(payment.detached, false);
    assert.equal(Object.hasOwn(payment, 'installment'), false);
    assert.deepEqual(normalizeAsaasWebhook({ id: 'evt_installment_link', event: 'PAYMENT_RECEIVED', payment: raw }).payment, payment);
  }
});

test('distinguishes a malformed canonical subscription reference from an omitted one', async () => {
  for (const [externalReference, invalid] of [
    [undefined, undefined], [null, undefined], ['', undefined], ['another-order', undefined], [' invalid ', true], [false, true],
  ]) {
    const raw = { ...rawSubscription, externalReference };
    const { adapter } = fakeProvider(() => raw);
    const subscription = await adapter.lookupSubscription(raw.id);
    assert.equal(subscription.invalidReference, invalid);
    assert.deepEqual(normalizeAsaasWebhook({ id: 'evt_subscription_ref', event: 'SUBSCRIPTION_UPDATED', subscription: raw }).subscription, subscription);
  }
});

test('invalid monetary values and dates are never coerced into business data', async () => {
  const { adapter } = fakeProvider(() => ({ ...rawPayment, value: '19.995', dueDate: '2026-02-30', originalDueDate: undefined }));
  const payment = await adapter.lookupPayment('pay_123');
  assert.equal(payment.amountCents, null);
  assert.equal(payment.dueDate, null);
  assert.equal(payment.originalDueDate, null);
});

test('paid split lookup binds the official nested payment ID and returns a restricted projection', async () => {
  const id = '00000000-0000-4000-8000-000000000123';
  const walletId = '00000000-0000-4000-8000-000000000456';
  const paid = { id, walletId, status: 'DONE', fixedValue: 4.80, totalValue: 4.8,
    payment: { id: 'pay_123', externalReference: 'order_example', invoiceNumber: 'internal invoice' },
    destinationAccountId: 'internal destination' };
  const { adapter, calls } = fakeProvider(url => new URL(url).pathname.endsWith(id) ? paid : new Response(null, { status: 404 }));
  assert.deepEqual(await adapter.lookupPersonalPaidSplit(id), {
    id, walletId, status: 'DONE', paymentId: 'pay_123', paymentReference: 'order_example',
    fixedValue: 4.8, percentualValue: null, totalValue: 4.8,
  });
  assert.equal(await adapter.lookupPersonalPaidSplit('missing'), null);
  assert.equal(calls[0].url, `${sandbox}/payments/splits/paid/${id}`);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.access_token, apiKey);
  assert.equal('body' in calls[0].options, false);
  await assert.rejects(adapter.lookupPersonalPaidSplit('../bad'), { code: 'asaas-invalid-request' });
  for (const invalid of [{ ...paid, id: 'other' }, { ...paid, payment: { id: null } }, { ...paid, totalValue: '1.999' }]) {
    const { adapter } = fakeProvider(() => invalid);
    await assert.rejects(adapter.lookupPersonalPaidSplit(id), { code: 'asaas-invalid-response' });
  }
});

test('detects a completed partial refund even while the original payment status is confirmed', async () => {
  const refunds = [
    { status: 'DONE', value: 2.15 },
    { status: 'DONE', value: 0.29 },
    { status: 'PENDING', value: 3.50 },
    { status: 'CANCELLED', value: 4.99 },
  ];
  const { adapter } = fakeProvider(() => ({ ...rawPayment, refunds }));
  const payment = await adapter.lookupPayment('pay_123');
  assert.equal(payment.status, 'CONFIRMED');
  assert.equal(payment.amountCents, 1999);
  assert.equal(payment.refundedAmountCents, 244);
  assert.equal('refunds' in payment, false);

  refunds.push({ status: 'DONE', value: 'invalid' });
  assert.equal((await adapter.lookupPayment('pay_123')).refundedAmountCents, null);
});

test('fails closed for mismatched ids, malformed provider data and ambiguous checkout pagination', async () => {
  const shouldReject = async (response, check) => {
    const { adapter } = fakeProvider(() => response);
    await assert.rejects(check(adapter), { code: 'asaas-invalid-response', status: 502 });
  };
  await shouldReject({ id: '../bad' }, a => a.createCheckout(order));
  await shouldReject({ id: 'pay_other', status: 'CONFIRMED' }, a => a.lookupPayment('pay_123'));
  await shouldReject(new Response('unparseable'), a => a.lookupPayment('pay_123'));
  await shouldReject({ data: [rawPayment], hasMore: true }, a => a.listCheckoutPayments(checkoutId));
});

test('upstream errors surface without provider body, credentials, or user data', async () => {
  const { adapter } = fakeProvider(() => new Response(`secret fixture ${apiKey}`, { status: 401 }));
  await assert.rejects(adapter.createCheckout(order), e => {
    assert.ok(e instanceof AsaasError);
    assert.equal(e.code, 'asaas-request-failed');
    assert.equal(e.upstreamStatus, 401);
    assert.equal(e.status, 502);
    assert.doesNotMatch(e.message, /secret fixture|test_asaas/);
    return true;
  });
  const limited = fakeProvider(() => new Response(null, { status: 429 }));
  await assert.rejects(limited.adapter.lookupPayment('pay_123'), { status: 503, upstreamStatus: 429 });
  const unavailable = fakeProvider(() => { throw new Error('sensitive upstream content'); });
  await assert.rejects(unavailable.adapter.lookupPayment('pay_123'), { code: 'asaas-unavailable', status: 503 });
});
