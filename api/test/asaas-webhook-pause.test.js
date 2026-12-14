import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deriveKey, open } from '../integrations/crypto.js';
import { boundPort, eventually } from './helpers.mjs';

const origin = 'https://budboost.test';
const webhook = '/api/billing/asaas/webhook';
const day = '2027-01-20';
const plans = {
  personal: { id: 'personal', label: 'Personal', seats: 2, buddyCredits: 20, amountCents: 1100 },
  'personal-ref': { id: 'personal-ref', label: 'Personal por referência', seats: 3, buddyCredits: 30, amountCents: 1250 },
  topup: { id: 'credits', label: 'Recarga de teste', credits: 10, amountCents: 1500 },
  subscription: { id: 'essencial', kind: 'individual', label: 'Essencial', credits: 0, amountCents: 1900 },
  split: { id: 'mensal', label: 'Treino mensal', trainerId: 'trainer', learnerId: 'student',
    customerId: 'cus_split_fixture', walletId: '00000000-0000-4000-8000-000000000002', percentualValue: 50, amountCents: 10000 },
};
const issuer = '00000000-0000-4000-8000-000000000001';
const splitId = '00000000-0000-4000-8000-000000000003';
const journals = ['asaas-sandbox.json', 'buddy-topups-sandbox.json', 'buddy-subscriptions-sandbox.json', 'personal-split-orders-sandbox.json'];

test('Asaas notices for the four existing journals queue without an API key and reconcile after it returns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-asaas-webhook-pause-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const ids = ['trainer', 'trainer-ref', 'student', 'individual', 'buyer', 'admin'];
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: ids.map(id => ({ id, name: id, admin: id === 'admin' })),
    creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dir, 'org.json'), JSON.stringify({ v: 1, trainers: ['trainer', 'trainer-ref'].map(userId => ({ userId, since: 1 })),
    grants: [{ id: 'grant_split', memberId: 'student', granteeId: 'trainer', kind: 'trainer',
      gymId: null, status: 'active', scopes: { metrics: 'none', plans: 'none' } }] }));
  const shim = path.join(dir, 'provider.mjs');
  const callsFile = path.join(dir, 'provider-calls');
  const refundFile = path.join(dir, 'confirmed-refund');
  fs.writeFileSync(shim, `
    import assert from 'node:assert/strict';
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const [plans, issuer, splitId, callsFile, refundFile] = ${JSON.stringify([plans, issuer, splitId, callsFile, refundFile])};
    const dir = process.env.DATA_DIR;
    const read = kind => JSON.parse(readFileSync(path.join(dir, 'provider-' + kind + '.json'), 'utf8'));
    const kindFrom = (id, prefix) => Object.keys(plans).find(kind => id === prefix + kind);
    Date.now = () => Number(process.env.FIXTURE_NOW);
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api-sandbox.asaas.com');
      appendFileSync(callsFile, options.method + ' ' + url.pathname + url.search + '\\n');
      assert.equal(process.env.FIXTURE_PROVIDER, '1', 'Asaas was called while only webhook intake was available');
      if (options.method === 'GET' && url.pathname === '/v3/wallets/') {
        return Response.json({ data: [{ id: issuer }], hasMore: false });
      }
      if (options.method === 'POST' && url.pathname === '/v3/checkouts') {
        const checkout = JSON.parse(options.body);
        const kind = Object.keys(plans).find(key => plans[key].amountCents / 100 === checkout.items[0].value);
        assert.ok(kind);
        assert.deepEqual(checkout.chargeTypes, [kind === 'topup' ? 'DETACHED' : 'RECURRENT']);
        writeFileSync(path.join(dir, 'provider-' + kind + '.json'), JSON.stringify(checkout), { flag: 'wx' });
        return Response.json({ id: 'checkout_' + kind });
      }
      function canonicalPayment(kind) {
        assert.ok(kind);
        const checkout = read(kind);
        const refund = kind === 'topup' && existsSync(refundFile);
        return { id: 'pay_' + kind, externalReference: checkout.externalReference, checkoutSession: 'checkout_' + kind,
          status: refund ? 'REFUNDED' : 'RECEIVED', billingType: 'CREDIT_CARD', value: checkout.items[0].value,
          ...(kind === 'topup' ? {} : { subscription: 'sub_' + kind, dueDate: checkout.subscription.nextDueDate,
            paymentDate: checkout.subscription.nextDueDate }),
          ...(kind === 'split' ? { customer: checkout.customer, netValue: 96,
            split: [{ id: splitId, walletId: plans.split.walletId, percentualValue: 50, totalValue: 48, status: 'DONE' }] } : {}),
          refunds: refund ? [{ status: 'DONE', value: checkout.items[0].value }] : null };
      }
      assert.equal(options.method, 'GET');
      if (url.pathname === '/v3/payments') {
        return Response.json({ data: [canonicalPayment(kindFrom(url.searchParams.get('checkoutSession'), 'checkout_'))], hasMore: false });
      }
      if (url.pathname.startsWith('/v3/payments/')) return Response.json(canonicalPayment(kindFrom(url.pathname.split('/').at(-1), 'pay_')));
      if (url.pathname.startsWith('/v3/subscriptions/')) {
        const kind = kindFrom(url.pathname.split('/').at(-1), 'sub_');
        assert.ok(kind);
        const checkout = read(kind);
        return Response.json({ id: 'sub_' + kind, externalReference: checkout.externalReference, status: 'ACTIVE',
          paymentDate: checkout.subscription.nextDueDate, cycle: 'MONTHLY', billingType: 'CREDIT_CARD', value: checkout.items[0].value,
          ...(kind === 'split' ? { customer: checkout.customer, split: [{ walletId: plans.split.walletId, percentualValue: 50 }] } : {}) });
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
  async function start({ key = false, webhookToken = true, checkout = false, now = Date.parse(`${day}T12:00:00Z`) } = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', shim, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
        DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', PORT: '0', TRAINERS: 'on',
        FIXTURE_NOW: String(now), FIXTURE_PROVIDER: key && webhookToken ? '1' : '0',
        BUDDY_ENABLED: '1', OPENAI_API_KEY: 'synthetic-fixture-never-used',
        BUDBOOST_APP_ACCESS_PILOT: '1', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'individual',
        ASAAS_PERSONAL_SANDBOX: checkout ? '1' : '0', ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'trainer,trainer-ref',
        ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([plans.personal, plans['personal-ref']]),
        ASAAS_BUDDY_TOPUPS_SANDBOX: checkout ? '1' : '0', ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'buyer',
        ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([plans.topup]),
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: checkout ? '1' : '0', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'individual',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([plans.subscription]),
        ASAAS_PERSONAL_SPLIT_SANDBOX: checkout ? '1' : '0', ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
        ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify([plans.split]),
        ...(key ? { ASAAS_SANDBOX_API_KEY: 'fixture-sandbox-key' } : {}),
        ...(webhookToken ? { ASAAS_SANDBOX_WEBHOOK_TOKEN: token } : {}),
      },
    });
    closed = once(child, 'close');
    let log = '';
    child.stdout.on('data', chunk => log += String(chunk));
    child.stderr.on('data', chunk => log += String(chunk));
    address = 'http://127.0.0.1:' + await boundPort(child, () => log);
  }
  const cookie = uid => {
    const payload = `${uid}:${Date.UTC(2027, 2, 1)}:0:c`;
    return { Cookie: '__Host-gymsid=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url') };
  };
  async function request(route, { uid, body, signature, raw } = {}) {
    const bytes = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const response = await fetch(address + route, { method: bytes === undefined ? 'GET' : 'POST', body: bytes,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(uid ? cookie(uid) : {}),
        ...(signature ? { 'asaas-access-token': signature } : {}) } });
    return { status: response.status, body: await response.json() };
  }
  const notify = body => request(webhook, { body, signature: token });
  function statusBeforeBody(signature) {
    return new Promise((resolve, reject) => {
      const client = httpRequest(address + webhook, { method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': '100',
          ...(signature ? { 'asaas-access-token': signature } : {}) } }, response => {
        response.resume();
        response.once('end', () => { resolve(response.statusCode); client.destroy(); });
      });
      client.once('error', reject);
      client.flushHeaders();
    });
  }
  const accepted = { status: 200, body: { ok: true } };
  const ledgerFiles = () => journals.map(name => fs.readFileSync(path.join(dir, 'billing', name)));
  const inboxFile = path.join(dir, 'billing', 'asaas-inbox.enc');
  const inboxBytes = () => fs.readFileSync(inboxFile, 'utf8');
  const inboxKey = deriveKey(`budboost-asaas-inbox:${secret}`);
  const inbox = () => JSON.parse(open(inboxKey, inboxBytes(), 'budboost-asaas-inbox:v1'));
  const calls = () => fs.readFileSync(callsFile, 'utf8');
  const refs = kind => JSON.parse(fs.readFileSync(path.join(dir, 'provider-' + kind + '.json'), 'utf8')).externalReference;
  const credit = async () => (await request('/api/buddy', { uid: 'buyer' })).body.credits;
  const seatPlan = async (uid = 'trainer') => (await request('/api/billing/personal', { uid })).body.plan;
  const appAccess = async () => (await request('/api/config', { uid: 'individual' })).body.appAccess;
  const statement = async () => (await request('/api/billing/personal-split/statement', { uid: 'trainer' })).body.entries;
  const initialTopup = { id: 'notice_initial_credit', event: 'PAYMENT_RECEIVED',
    payment: { id: 'pay_topup', checkoutSession: 'checkout_topup', status: 'RECEIVED' } };

  await start();
  assert.equal((await notify(initialTopup)).status, 404);
  assert.equal(fs.existsSync(inboxFile), false);
  assert.equal(fs.existsSync(callsFile), false);

  await start({ key: true, checkout: true });
  assert.equal((await request('/api/admin/buddy/access', { uid: 'admin', body: { userId: 'buyer', plan: 'buddy', credits: 1 } })).status, 200);
  for (const [route, uid, params] of [
    ['/api/billing/personal', 'trainer', { planId: plans.personal.id }],
    ['/api/billing/personal', 'trainer-ref', { planId: plans['personal-ref'].id }],
    ['/api/billing/buddy/topups', 'buyer', { packId: plans.topup.id }],
    ['/api/billing/buddy/subscriptions', 'individual', { planId: plans.subscription.id }],
    ['/api/billing/personal-split/checkout', 'student', { offerId: plans.split.id }],
  ]) assert.equal((await request(route, { uid, body: params })).status, 201, route);
  assert.deepEqual(await notify(initialTopup), accepted);
  await eventually(() => inbox().completed.includes(initialTopup.id));
  assert.equal(await credit(), 11);
  const before = ledgerFiles();
  const beforeCalls = calls();

  const checkoutPaid = kind => ({ id: `notice_${kind}_paid`, event: 'CHECKOUT_PAID', checkout: {
    id: 'checkout_' + kind, externalReference: refs(kind), status: 'PAID', chargeTypes: ['RECURRENT'],
  } });
  const reversal = { id: 'notice_topup_reversed', event: 'PAYMENT_REFUNDED', dateCreated: `${day}T12:03:00Z`,
    payment: { id: 'pay_topup', checkoutSession: 'checkout_topup', externalReference: refs('topup'), status: 'REFUNDED' } };
  const personalByReference = { id: 'notice_personal_by_reference', event: 'PAYMENT_RECEIVED',
    payment: { id: 'pay_personal-ref', externalReference: refs('personal-ref') } };
  const acceptedDuringPause = [...['personal', 'subscription', 'split'].map(checkoutPaid), personalByReference, reversal];

  await start({ webhookToken: false });
  const beforeInbox = inboxBytes();
  assert.equal((await notify(checkoutPaid('personal'))).status, 404);
  assert.equal(inboxBytes(), beforeInbox);

  await start();
  for (const signature of [undefined, 'wrong-synthetic-token']) {
    assert.equal(await statusBeforeBody(signature), 401);
  }
  assert.equal((await request(webhook, { raw: '{malformed', signature: token })).status, 400);
  assert.equal((await notify({ id: 'notice_bad_shape', event: 'PAYMENT_REFUNDED', payment: {} })).status, 400);
  assert.deepEqual(await notify({ event: 'FIXTURE_NOT_MAPPED' }), accepted);
  const conflicts = [
    { ...checkoutPaid('personal'), id: 'notice_wrong_checkout', checkout: { ...checkoutPaid('personal').checkout, id: 'checkout_subscription' } },
    { ...checkoutPaid('personal'), id: 'notice_wrong_terms', checkout: { ...checkoutPaid('personal').checkout, chargeTypes: ['DETACHED'] } },
    { ...checkoutPaid('personal'), id: 'notice_wrong_state', checkout: { ...checkoutPaid('personal').checkout, status: 'ACTIVE' } },
    { ...reversal, id: 'notice_wrong_payment', payment: { ...reversal.payment, id: 'pay_unknown' } },
    { ...reversal, id: 'notice_wrong_subscription', payment: { ...reversal.payment, subscription: 'sub_subscription' } },
    { ...reversal, id: 'notice_unlinked', payment: { id: 'pay_unknown' } },
  ];
  for (const conflict of conflicts) {
    const rejected = await notify(conflict);
    assert.equal(rejected.status, 503, conflict.id);
    assert.equal(rejected.body.code, 'billing-retry-event');
  }
  assert.equal(inboxBytes(), beforeInbox);
  assert.deepEqual(ledgerFiles(), before);
  assert.equal(calls(), beforeCalls);

  for (const event of acceptedDuringPause) assert.deepEqual(await notify(event), accepted);
  const queuedBytes = inboxBytes();
  assert.match(queuedBytes, /^v1\./);
  assert.doesNotMatch(queuedBytes, /notice_(personal|subscription|split|topup)|checkout_personal|pay_topup/);
  assert.deepEqual(inbox().pending.map(row => [row.event.id, row.attempts]), acceptedDuringPause.map(event => [event.id, 0]));
  assert.deepEqual(await notify(checkoutPaid('personal')), accepted);
  assert.deepEqual(await notify(reversal), accepted);
  assert.equal(inboxBytes(), queuedBytes);
  assert.deepEqual(ledgerFiles(), before);
  assert.equal(calls(), beforeCalls);

  await start({ now: Date.parse(`${day}T12:04:00Z`) });
  assert.equal(inboxBytes(), queuedBytes);
  assert.equal(await credit(), 11);
  assert.equal((await seatPlan()).limit, 0);
  assert.equal((await seatPlan('trainer-ref')).limit, 0);
  assert.equal((await appAccess()).tier, 'free');
  assert.deepEqual(await statement(), []);
  assert.deepEqual(ledgerFiles(), before);
  assert.equal(calls(), beforeCalls);

  fs.writeFileSync(refundFile, '');
  await start({ key: true, now: Date.parse(`${day}T12:05:00Z`) });
  await eventually(() => acceptedDuringPause.every(event => inbox().completed.includes(event.id)));
  assert.deepEqual(inbox().pending, []);
  assert.equal((await seatPlan()).limit, 2);
  assert.equal((await seatPlan('trainer-ref')).limit, 3);
  assert.equal((await appAccess()).tier, 'essential');
  assert.equal(await credit(), 1);
  assert.deepEqual((await statement()).map(row => [row.paymentId, row.trainerNetCents]), [['pay_split', 4800]]);
  const canonicalFetches = calls().slice(beforeCalls.length);
  assert.equal(canonicalFetches.match(/GET \/v3\/payments\/pay_topup\n/g)?.length, 1);
  for (const kind of ['personal', 'personal-ref', 'subscription', 'split']) {
    assert.match(canonicalFetches, new RegExp(`GET /v3/subscriptions/sub_${kind}\\n`));
  }
  assert.doesNotMatch(canonicalFetches, /DELETE|\/cancel/);

  const processedFiles = ledgerFiles();
  const processedInbox = inboxBytes();
  const processedCalls = calls();
  await start({ key: true, now: Date.parse(`${day}T12:06:00Z`) });
  for (const event of acceptedDuringPause) {
    assert.equal(inbox().completed.filter(id => id === event.id).length, 1);
    assert.deepEqual(await notify(event), accepted);
  }
  assert.equal(inboxBytes(), processedInbox);
  assert.deepEqual(ledgerFiles(), processedFiles);
  assert.equal(calls(), processedCalls);
});
