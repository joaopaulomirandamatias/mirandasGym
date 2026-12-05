import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { personalSplitRule, projectPersonalSplit } from '../billing/personal-split-reconciliation.js';
import { createPersonalSplitStore } from '../billing/personal-split-store.js';
import { reconcileKnownPersonalCharge } from '../billing/personal-split-reconcile.js';

// Synthetic snapshots follow the Asaas GET /payments/{id} and refund response shapes.
const contract = {
  reference: 'bb-split-test-contract', subscriptionId: 'sub_sandbox_test',
  issuerWalletId: '00000000-0000-4000-8000-000000000001',
  walletId: '00000000-0000-4000-8000-000000000002',
  percentualValue: 50,
};
const payout = {
  id: '00000000-0000-4000-8000-000000000003', walletId: contract.walletId,
  fixedValue: null, percentualValue: 50, totalValue: 49.99, status: 'DONE',
};
const paid = (overrides = {}) => ({
  object: 'payment', id: 'pay_sandbox_test', subscription: contract.subscriptionId,
  externalReference: contract.reference, billingType: 'CREDIT_CARD',
  dueDate: '2027-01-20', value: 104.97, netValue: 99.97, status: 'RECEIVED',
  deleted: false, refunds: null, split: [{ ...payout }], ...overrides,
});
const refunded = (value, splitValue, status = 'DONE', done = true) => ({
  dateCreated: '2027-02-01 10:30:00', value, status,
  refundedSplits: [{ id: payout.id, value: splitValue, done }],
});

test('calculates the estimate from netValue and uses the verified settlement, in exact cents', () => {
  const result = projectPersonalSplit(contract, paid({ split: [{ ...payout, totalValue: 49.98 }] }));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(
    [result.grossCents, result.feesCents, result.netCents, result.expectedTrainerCents, result.expectedIssuerCents],
    [10497, 500, 9997, 4999, 4998],
  );
  assert.deepEqual([result.trainerNetCents, result.issuerNetCents], [4998, 4999]);
});

test('validates the explicit rule and supports all four percentage decimal places', () => {
  const fraction = { ...contract, percentualValue: '33.3333' };
  const preview = projectPersonalSplit(fraction, paid({
    value: 130, netValue: 120, split: [{ ...payout, percentualValue: 33.3333, totalValue: 40 }],
  }));
  assert.equal(preview.trainerNetCents, 4000);
  assert.equal(preview.issuerNetCents, 8000);
  assert.deepEqual(personalSplitRule(fraction), { walletId: contract.walletId, percentualValue: 33.3333 });
  for (const terms of [
    { ...contract, percentualValue: '33.33333' },
    { ...contract, percentualValue: 100.0001 },
    { ...contract, percentualValue: 0 },
    { ...contract, walletId: contract.issuerWalletId },
    { ...contract, fixedCents: 200 },
    { ...contract, percentualValue: undefined },
  ]) assert.throws(() => personalSplitRule(terms), TypeError);
});

test('reconciles a fixed transfer and withholds totals when it would exceed netValue', () => {
  const fixed = { ...contract, percentualValue: undefined, fixedCents: 9997 };
  const split = [{ ...payout, percentualValue: null, fixedValue: 99.97, totalValue: 99.97 }];
  assert.deepEqual(personalSplitRule(fixed), { walletId: contract.walletId, fixedValue: 99.97 });
  assert.equal(projectPersonalSplit(fixed, paid({ split })).issuerNetCents, 0);

  const result = projectPersonalSplit(fixed, paid({
    netValue: 99.96, split: [{ ...split[0], status: 'BLOCKED_BY_VALUE_DIVERGENCE' }],
  }));
  assert.ok(result.issues.includes('split-exceeds-net'));
  assert.equal(result.trainerNetCents, null);
  assert.equal(result.issuerNetCents, null);
});

test('separates late, confirmed, settled, cancelled and unrecognized provider states', () => {
  const statuses = [
    ['OVERDUE', 'CANCELLED', null],
    ['CONFIRMED', 'AWAITING_CREDIT', null],
    ['RECEIVED', 'DONE', 4999],
    ['RECEIVED', 'CANCELLED', null],
    ['RECEIVED', 'NEW_SPLIT_STATUS', null],
  ];
  for (const [status, splitStatus, expected] of statuses) {
    const result = projectPersonalSplit(contract, paid({ status, split: [{ ...payout, status: splitStatus }] }));
    assert.equal(result.status, status);
    assert.equal(result.splitStatus, splitStatus === 'NEW_SPLIT_STATUS' ? 'UNKNOWN' : splitStatus);
    assert.equal(result.trainerNetCents, expected);
  }
  assert.equal(projectPersonalSplit(contract, paid({ status: 'PENDING', deleted: true, split: null })).status, 'DELETED');
});

test('calculates partial refunds from all DONE items and only completed split reversals', () => {
  const result = projectPersonalSplit(contract, paid({
    refunds: [
      refunded(14.02, 9.02), refunded(9.03, 2.03),
      refunded(3.05, 1.05, 'PENDING', false), refunded(1, 1, 'CANCELLED', false),
    ],
  }));
  assert.deepEqual(result.issues, []);
  assert.equal(result.refunds.length, 4);
  assert.equal(result.customerRefundedCents, 2305);
  assert.equal(result.trainerRefundedCents, 1105);
  assert.equal(result.trainerNetCents, 3894);
  assert.equal(result.issuerNetCents, 3798);

  const inProgress = projectPersonalSplit(contract, paid({ refunds: [refunded(14.02, 9.02, 'DONE', false)] }));
  assert.deepEqual(inProgress.issues, ['pending-split-refund']);
  assert.equal(inProgress.customerRefundedCents, 1402);
  assert.equal(inProgress.trainerRefundedCents, 0);
  assert.equal(inProgress.trainerNetCents, null);
  assert.equal(inProgress.issuerNetCents, null);
});

test('keeps the fee on a full refund and requires evidence that completed transfers reversed', () => {
  const fullRefund = paid({
    status: 'REFUNDED', split: [{ ...payout, status: 'REFUNDED' }],
    refunds: [refunded(104.97, 49.99)],
  });
  const result = projectPersonalSplit(contract, fullRefund);
  assert.equal(result.grossCents, 10497);
  assert.equal(result.customerRefundedCents, 10497);
  assert.equal(result.trainerNetCents, 0);
  assert.equal(result.issuerNetCents, -500);
  assert.deepEqual(result.issues, []);
  assert.ok(projectPersonalSplit(contract, { ...fullRefund, refunds: null }).issues.includes('incomplete-full-refund'));
  assert.ok(projectPersonalSplit(contract, { ...fullRefund, split: [payout] }).issues.includes('incomplete-split-refund'));
  assert.ok(projectPersonalSplit(contract, { ...fullRefund, refunds: [refunded(104.97, 20)] }).issues.includes('incomplete-split-refund'));

  const cancelled = { ...fullRefund, split: [{ ...payout, status: 'CANCELLED' }], refunds: [{ value: 104.97, status: 'DONE' }] };
  assert.equal(projectPersonalSplit(contract, cancelled).issuerNetCents, -500);
  assert.equal(projectPersonalSplit(contract, { ...cancelled, netValue: null }).issuerNetCents, null);
  assert.equal(projectPersonalSplit(contract, { ...cancelled, refunds: [refunded(104.97, 49.99)] }).issuerNetCents, null);
});

test('withholds reconciled balances on provider discrepancies', () => {
  const checks = [
    [paid({ split: [] }), 'missing-personal-split'],
    [paid({ split: [{ ...payout, walletId: contract.issuerWalletId }] }), 'missing-personal-split'],
    [paid({ split: [payout, { ...payout, walletId: contract.issuerWalletId }] }), 'unexpected-split-destination'],
    [paid({ split: [{ ...payout, percentualValue: 49 }] }), 'split-rule-mismatch'],
    [paid({ split: [{ ...payout, totalValue: 50 }] }), 'split-total-mismatch'],
    [paid({ refunds: [{ value: 10, status: 'DONE' }] }), 'missing-split-refund-details'],
    [paid({ refunds: [refunded(200, 49.99)] }), 'refund-exceeds-payment'],
    [paid({ status: 'OVERDUE' }), 'settlement-with-unpaid-charge'],
  ];
  for (const [data, issue] of checks) {
    const result = projectPersonalSplit(contract, data);
    assert.ok(result.issues.includes(issue), issue);
    assert.equal(result.trainerNetCents, null);
    assert.equal(result.issuerNetCents, null);
  }
});

test('rejects other subscriptions, products, and malformed amounts', () => {
  for (const override of [
    { externalReference: 'different-contract' }, { subscription: 'sub_else' },
    { billingType: 'PIX' }, { installment: 'installment_other' },
    { value: 12.345 }, { dueDate: '2027-02-30' },
  ]) assert.throws(() => projectPersonalSplit(contract, paid(override)), TypeError);
  assert.equal(projectPersonalSplit(contract, paid({ externalReference: null })).paymentId, paid().id);
});

function tempLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-personal-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'personal-split.json');
}

const notice = (eventId, loadPayment = async () => paid(), paymentId = paid().id) => ({ eventId, paymentId, contract, loadPayment });

test('persists one record per charge, deduplicates events after restart, and isolates contract reads', async t => {
  const file = tempLedger(t);
  const store = createPersonalSplitStore(file);
  const first = await store.reconcile(notice('evt_paid&321'));
  assert.equal(first.duplicate, false);
  const other = paid({ id: 'pay_next_cycle', dueDate: '2027-02-20' });
  assert.equal((await store.reconcile(notice('evt_next', async () => other, other.id))).charge.paymentId, other.id);
  first.charge.grossCents = 1;
  assert.equal(store.getCharge(paid().id, contract.reference).grossCents, 10497);
  assert.equal(store.getCharge(paid().id, 'unrelated-contract'), null);
  const reopened = createPersonalSplitStore(file);
  const repeated = await reopened.reconcile(notice('evt_paid&321', () => assert.fail('event should not fetch again')));
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.charge.trainerNetCents, 4999);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).charges).length, 2);
  await assert.rejects(() => reopened.reconcile(notice('evt_paid&321', async () => other, other.id)), /another charge/);
  await assert.rejects(() => reopened.reconcile({
    ...notice('evt_changed'), contract: { ...contract, percentualValue: 73 },
  }), /terms differ/);
});

test('serializes lookups for one charge and uses the current snapshot during out-of-order delivery', async t => {
  const file = tempLedger(t);
  const store = createPersonalSplitStore(file);
  const seen = [];
  const wait = Promise.withResolvers();
  const first = store.reconcile(notice('evt_overdue', async id => {
    seen.push(id);
    return wait.promise;
  }));
  const later = store.reconcile(notice('evt_paid', async id => {
    seen.push(id);
    return paid();
  }));
  await Promise.resolve();
  assert.deepEqual(seen, [paid().id]);
  wait.resolve(paid({ status: 'OVERDUE', split: [{ ...payout, status: 'CANCELLED' }] }));
  assert.equal((await first).charge.status, 'OVERDUE');
  assert.equal((await later).charge.trainerNetCents, 4999);
  const lateOverdue = await store.reconcile(notice('evt_old_overdue_delivered_after_receipt'));
  assert.equal(lateOverdue.charge.status, 'RECEIVED');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).charges).length, 1);
});

test('leaves an event retryable after a failed lookup, invalid association or durable write', async t => {
  const file = tempLedger(t);
  const store = createPersonalSplitStore(file);
  await assert.rejects(() => store.reconcile(notice('evt_retry', async () => { throw Error('upstream offline'); })), /offline/);
  await assert.rejects(() => store.reconcile(notice('evt_retry', async () => paid({ id: 'pay_other' }))), /different payment/);
  await assert.rejects(() => store.reconcile(notice('evt_retry', async () => paid({ subscription: 'sub_other' }))), /not associated/);
  fs.mkdirSync(file + '.tmp');
  await assert.rejects(() => store.reconcile(notice('evt_retry')), { code: 'EISDIR' });
  assert.equal(store.getCharge(paid().id, contract.reference), null);
  fs.rmdirSync(file + '.tmp');
  assert.equal((await store.reconcile(notice('evt_retry'))).duplicate, false);
  assert.equal((await store.reconcile(notice('evt_retry'))).duplicate, true);
});

test('the operator command makes only a Sandbox GET and stores a projection without provider personal data', async t => {
  const base = path.dirname(tempLedger(t));
  const filename = path.join(base, 'contract.json');
  fs.writeFileSync(filename, JSON.stringify(contract));
  const env = { BUDBOOST_PERSONAL_SPLIT_DIR: path.join(base, 'operator-ledger'), ASAAS_SANDBOX_API_KEY: 'synthetic-sandbox-key' };
  const args = [filename, paid().id];
  const requests = [];
  const run = payment => reconcileKnownPersonalCharge(args, {
    env, fetchImpl: async (url, opts) => {
      requests.push({ url, method: opts.method, redirect: opts.redirect });
      assert.equal(opts.body, undefined);
      assert.equal(opts.headers.access_token, 'synthetic-sandbox-key');
      return Response.json({ ...payment, customer: 'cus_fixture', creditCard: { creditCardNumber: '0000' } });
    },
  });

  const received = await run(paid());
  assert.equal(received.trainerNetCents, 4999);
  assert.equal(received.issuerNetCents, 4998);
  assert.equal(received.walletId, undefined);
  const refund = await run(paid({ refunds: [refunded(2, 1)] }));
  assert.equal(refund.trainerNetCents, 4899);
  assert.equal(refund.issuerNetCents, 4898);
  assert.deepEqual(requests, [
    { url: 'https://api-sandbox.asaas.com/v3/payments/pay_sandbox_test', method: 'GET', redirect: 'error' },
    { url: 'https://api-sandbox.asaas.com/v3/payments/pay_sandbox_test', method: 'GET', redirect: 'error' },
  ]);
  const raw = fs.readFileSync(path.join(env.BUDBOOST_PERSONAL_SPLIT_DIR, 'personal-split-sandbox.json'), 'utf8');
  assert.doesNotMatch(raw, /cus_fixture|creditCard|synthetic-sandbox-key/);
  assert.equal(Object.keys(JSON.parse(raw).charges).length, 1);
});

test('the operator command protects the journal against simultaneous command invocations', async t => {
  const base = path.dirname(tempLedger(t));
  const filename = path.join(base, 'contract.json');
  fs.writeFileSync(filename, JSON.stringify(contract));
  const env = { BUDBOOST_PERSONAL_SPLIT_DIR: base, ASAAS_SANDBOX_API_KEY: 'synthetic-sandbox-key' };
  const args = [filename, paid().id];
  const wait = Promise.withResolvers();
  const running = reconcileKnownPersonalCharge(args, { env, fetchImpl: () => wait.promise });
  await assert.rejects(() => reconcileKnownPersonalCharge(args, {
    env, fetchImpl: () => assert.fail('a second command must not fetch before obtaining the lock'),
  }), { code: 'EEXIST' });
  wait.resolve(Response.json(paid()));
  await running;
  assert.equal(fs.existsSync(path.join(base, 'personal-split-sandbox.json.lock')), false);
});
