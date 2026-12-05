const PROVIDER_ID = /^[A-Za-z0-9_-]{1,160}$/;
const WALLET_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RATE_SCALE = 10_000;
const ONE_HUNDRED_PERCENT = BigInt(100 * RATE_SCALE);
const PAYMENT_STATES = new Set([
  'PENDING', 'AWAITING_RISK_ANALYSIS', 'AUTHORIZED', 'CONFIRMED', 'RECEIVED', 'OVERDUE',
  'REFUNDED', 'PARTIALLY_REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL',
]);
const SPLIT_STATES = new Set([
  'PENDING', 'PROCESSING', 'PROCESSING_REFUND', 'AWAITING_CREDIT', 'DONE', 'CANCELLED',
  'REFUSED', 'REFUNDED', 'BLOCKED_BY_VALUE_DIVERGENCE',
]);
const REFUND_STATES = new Set(['DONE', 'CANCELLED', 'PENDING']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const personalSplitId = value => typeof value === 'string' && PROVIDER_ID.test(value);
const wallet = value => typeof value === 'string' && WALLET_ID.test(value) ? value.toLowerCase() : null;

function decimalUnits(value, places) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parts = /^(\d{1,13})(?:\.(\d{1,4}))?$/.exec(String(value));
  if (!parts || (parts[2]?.length ?? 0) > places) return null;
  const result = Number(parts[1]) * 10 ** places + Number((parts[2] || '').padEnd(places, '0'));
  return Number.isSafeInteger(result) ? result : null;
}

const cents = value => decimalUnits(value, 2);
const percentageUnits = value => decimalUnits(value, 4);
const isEmptyAmount = value => value == null || value === 0 || value === '0';

function dateOf(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

// One authorized destination and one immutable rule per learner's subscription.
// This returns the same item for Checkout `splits` or the subscription template `split`.
export function personalSplitRule({ issuerWalletId, walletId, fixedCents, percentualValue } = {}) {
  const recipient = wallet(walletId);
  const issuer = wallet(issuerWalletId);
  const rate = percentageUnits(percentualValue);
  if (!recipient || !issuer || recipient === issuer || (fixedCents == null) === (percentualValue == null)) {
    throw new TypeError('Invalid Personal split destination or rule.');
  }
  if (fixedCents != null) {
    if (!Number.isSafeInteger(fixedCents) || fixedCents <= 0 || cents(fixedCents / 100) !== fixedCents) {
      throw new TypeError('Invalid Personal fixed split.');
    }
    return { walletId: recipient, fixedValue: fixedCents / 100 };
  }
  if (!rate || BigInt(rate) > ONE_HUNDRED_PERCENT) throw new TypeError('Invalid Personal percentage split.');
  return { walletId: recipient, percentualValue: rate / RATE_SCALE };
}

function estimatePayout(netCents, rule) {
  if (netCents === null) return null;
  if (rule.fixedValue != null) {
    const fixed = cents(rule.fixedValue);
    return { estimate: fixed, min: fixed, max: fixed };
  }
  // Provider rounding isn't documented. Round half up for display, allow either adjacent
  // whole cent, and record the provider's totalValue as the settlement amount.
  const numerator = BigInt(netCents) * BigInt(percentageUnits(rule.percentualValue));
  return {
    estimate: Number((numerator + ONE_HUNDRED_PERCENT / 2n) / ONE_HUNDRED_PERCENT),
    min: Number(numerator / ONE_HUNDRED_PERCENT),
    max: Number((numerator + ONE_HUNDRED_PERCENT - 1n) / ONE_HUNDRED_PERCENT),
  };
}

function matchesRule(split, rule) {
  if (rule.fixedValue != null) {
    return cents(split.fixedValue) === cents(rule.fixedValue) && isEmptyAmount(split.percentualValue);
  }
  return percentageUnits(split.percentualValue) === percentageUnits(rule.percentualValue) && isEmptyAmount(split.fixedValue);
}

export function matchesPersonalSplitRule(data, rule) {
  return Array.isArray(data) && data.length === 1 && object(data[0]) &&
    wallet(data[0].walletId) === rule.walletId && data[0].disabled !== true && !data[0].disabledReason &&
    matchesRule(data[0], rule);
}

export function matchesPersonalSubscriptionSplit(data, rule) {
  if (!matchesPersonalSplitRule(data, rule)) return false;
  const [split] = data;
  // Asaas documents the template's status as optional. When present, only ACTIVE is usable.
  return split.status == null || split.status === 'ACTIVE';
}

function readRefunds(raw, splitId, settled, issues) {
  if (raw == null) return { refunds: [], customerCents: 0, trainerCents: 0, splitPending: false };
  if (!Array.isArray(raw)) throw new TypeError('Invalid Asaas refund list.');
  const refunds = [];
  let customerCents = 0;
  let trainerCents = 0;
  let splitPending = false;
  for (const item of raw) {
    const amountCents = cents(item?.value);
    if (amountCents === null || amountCents === 0) throw new TypeError('Invalid Asaas refund amount.');
    const status = REFUND_STATES.has(item.status) ? item.status : 'UNKNOWN';
    if (status === 'UNKNOWN') issues.add('unrecognized-refund-status');
    if (item.refundedSplits != null && !Array.isArray(item.refundedSplits)) throw new TypeError('Invalid Asaas split refund list.');
    if (status === 'DONE' && settled && item.refundedSplits == null) issues.add('missing-split-refund-details');
    const reversals = [];
    const seen = new Set();
    for (const reversal of item.refundedSplits || []) {
      const reversalCents = cents(reversal?.value);
      if (!personalSplitId(reversal?.id) || reversalCents === null || reversalCents > amountCents ||
          typeof reversal.done !== 'boolean' || seen.has(reversal.id)) {
        throw new TypeError('Invalid Asaas split refund.');
      }
      seen.add(reversal.id);
      const belongsToTrainer = reversal.id === splitId;
      if (!belongsToTrainer) issues.add('unmatched-refund-split');
      reversals.push({ splitId: reversal.id, amountCents: reversalCents, done: reversal.done });
      if (status === 'DONE' && belongsToTrainer) {
        if (reversal.done) trainerCents += reversalCents;
        else splitPending = true;
      }
    }
    refunds.push({ status, amountCents, reversals });
    if (status === 'DONE') customerCents += amountCents;
    if (!Number.isSafeInteger(customerCents) || !Number.isSafeInteger(trainerCents)) throw new TypeError('Invalid Asaas refund totals.');
  }
  return { refunds, customerCents, trainerCents, splitPending };
}

// payment is the current, authenticated GET /payments/{id} response. Webhook snapshots and
// checkout redirects are notification signals only. All amounts returned here are integer cents.
export function projectPersonalSplit(contract, payment) {
  const rule = personalSplitRule(contract);
  if (!personalSplitId(contract.reference) || !personalSplitId(contract.subscriptionId) ||
      !personalSplitId(payment?.id) || payment.subscription !== contract.subscriptionId ||
      (payment.externalReference != null && payment.externalReference !== contract.reference) ||
      payment.billingType !== 'CREDIT_CARD' || payment.installment != null) {
    throw new TypeError('Payment is not associated with this Personal subscription.');
  }
  const grossCents = cents(payment.value);
  const dueDate = dateOf(payment.dueDate);
  if (!grossCents || !dueDate) throw new TypeError('Invalid Asaas payment amount or due date.');
  const netCents = cents(payment.netValue);
  const issues = new Set();
  if (contract.amountCents != null && grossCents !== contract.amountCents) issues.add('unexpected-payment-amount');
  const status = payment.deleted === true ? 'DELETED' : PAYMENT_STATES.has(payment.status) ? payment.status : 'UNKNOWN';
  if (status === 'UNKNOWN') issues.add('unrecognized-payment-status');
  if (payment.netValue != null && (netCents === null || netCents > grossCents)) issues.add('invalid-payment-net');

  const splitItems = payment.split ?? [];
  if (!Array.isArray(splitItems) || splitItems.some(item => !object(item))) throw new TypeError('Invalid Asaas payment split list.');
  const split = splitItems.find(item => wallet(item.walletId) === rule.walletId);
  if (!split && (!['PENDING', 'DELETED'].includes(status) || splitItems.length)) issues.add('missing-personal-split');
  if (splitItems.length > 1) issues.add('unexpected-split-destination');
  if (split && (!personalSplitId(split.id) || !matchesRule(split, rule))) issues.add('split-rule-mismatch');
  const splitStatus = split ? (SPLIT_STATES.has(split.status) ? split.status : 'UNKNOWN') : null;
  if (splitStatus === 'UNKNOWN') issues.add('unrecognized-split-status');

  const feesCents = netCents !== null && netCents <= grossCents ? grossCents - netCents : null;
  const bounds = estimatePayout(feesCents === null ? null : netCents, rule);
  if (bounds?.max > netCents) issues.add('split-exceeds-net');
  const expectedTrainerCents = bounds?.estimate ?? null;
  const expectedIssuerCents = bounds && bounds.max <= netCents ? netCents - expectedTrainerCents : null;
  const reportedSplitCents = cents(split?.totalValue);
  const settled = splitStatus === 'DONE' || splitStatus === 'REFUNDED';
  if (settled && (!bounds || reportedSplitCents === null || reportedSplitCents < bounds.min || reportedSplitCents > bounds.max)) {
    issues.add('split-total-mismatch');
  }
  if (settled && ['PENDING', 'OVERDUE', 'DELETED'].includes(status)) issues.add('settlement-with-unpaid-charge');

  const { refunds, customerCents, trainerCents, splitPending } = readRefunds(payment.refunds, split?.id, settled, issues);
  if (customerCents > grossCents || trainerCents > customerCents) issues.add('refund-exceeds-payment');
  if (status === 'REFUNDED' && customerCents !== grossCents) issues.add('incomplete-full-refund');
  if (customerCents === grossCents && status !== 'REFUNDED') issues.add('incomplete-full-refund');
  if (status === 'PARTIALLY_REFUNDED' && (customerCents === 0 || customerCents >= grossCents)) issues.add('incomplete-partial-refund');
  if (settled && (trainerCents > reportedSplitCents || (splitStatus === 'REFUNDED' && trainerCents !== reportedSplitCents))) {
    issues.add('incomplete-split-refund');
  }
  if (!settled && trainerCents > 0) issues.add('incomplete-split-refund');
  if (status === 'REFUNDED' && settled && splitStatus !== 'REFUNDED') issues.add('incomplete-split-refund');
  if (splitPending) issues.add('pending-split-refund');
  const final = feesCents !== null && issues.size === 0 && ['RECEIVED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(status) &&
    (settled || (splitStatus === 'CANCELLED' && status === 'REFUNDED'));
  const appliedTrainerCents = final ? (settled ? reportedSplitCents : 0) : null;
  return {
    reference: contract.reference, subscriptionId: payment.subscription, paymentId: payment.id,
    rule, issuerWalletId: wallet(contract.issuerWalletId),
    dueDate, status, splitStatus, splitId: personalSplitId(split?.id) ? split.id : null,
    grossCents, feesCents, netCents, expectedTrainerCents, expectedIssuerCents, reportedSplitCents, refunds,
    customerRefundedCents: customerCents, trainerRefundedCents: trainerCents,
    trainerNetCents: final ? appliedTrainerCents - trainerCents : null,
    issuerNetCents: final ? netCents - appliedTrainerCents - (customerCents - trainerCents) : null,
    issues: [...issues],
  };
}
