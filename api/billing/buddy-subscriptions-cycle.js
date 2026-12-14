import { billingDay } from './store.js';

const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const SUSPENDED = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
export const RESTORES = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
export const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
export const ADVERSE_PAYMENT = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED',
  'PAYMENT_REFUND_IN_PROGRESS', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE',
  'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
export const CONFIRM_PAYMENT = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']);
export const SUBSCRIPTION_PAYMENT_EVENTS = new Set([...RESTORES, ...ADVERSE_PAYMENT, 'PAYMENT_CREATED',
  'PAYMENT_OVERDUE', 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED']);

export function paymentStatus(payment) {
  if (payment.refundedAmountCents > 0 || ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(payment.status)) return 'refunded';
  if (payment.deleted || payment.refundPending || SUSPENDED.has(payment.status)) return 'suspended';
  if (PAID.has(payment.status) && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return 'pending';
}

// Earlier journals record an anchor only after the payment opened a paid cycle.
export const paymentHadPaidCycle = payment => payment?.status === 'paid' || payment?.paidBeforeHold === true ||
  Number.isInteger(payment?.anchorDay);

export function currentPaidCycle(orders, at) {
  let latest = null;
  for (const order of orders) {
    for (const payment of order.payments) {
      if (payment.status === 'paid' && payment.startsAt <= at && payment.expiresAt > at &&
          (!latest || latest.payment.startsAt < payment.startsAt)) latest = { order, payment };
    }
  }
  return latest;
}

export function observePayment(order, known, payment, event, period) {
  if (known?.status === 'refunded') return null;
  let status = paymentStatus(payment);
  const older = event.at && known?.observedAt && event.at < known.observedAt;
  const adverse = ADVERSE_PAYMENT.has(event.type);
  const finalRefundPending = FINAL_REFUNDS.has(event.type) && status !== 'refunded';
  if (known?.finalRefundPending && status !== 'refunded' && !finalRefundPending) return null;
  const receiptOnHold = (known?.status === 'paid' || known?.status === 'suspended') &&
    status === 'suspended' && !payment.deleted && RESTORES.has(event.type);
  const waitingForRestoration = receiptOnHold && event.at && (!known.observedAt || event.at > known.observedAt) &&
    (!order.cancelledAt || period.startsAt <= order.cancelledAt);
  if (receiptOnHold && known.status === 'suspended') return waitingForRestoration ? { retry: true } : null;

  // Hold the verified cycle while a reversal notification outruns the lookup, even before its first grant.
  // A later confirmed observation can restore a suspended grant, and never a settled refund.
  let awaitingReversal = !!waitingForRestoration;
  if (finalRefundPending) {
    status = 'suspended';
    awaitingReversal = true;
  } else if (adverse && (status === 'paid' || status === 'pending')) {
    if (older) return null;
    status = 'suspended';
    awaitingReversal = true;
  }
  if (status === 'pending' && (CONFIRM_PAYMENT.has(event.type) || event.type === 'CHECKOUT_PAID')) return { retry: true };
  if (status === 'pending' && known && known.status !== 'pending') return null;
  if (status === 'paid') {
    if (older || (known?.status === 'suspended' && (!RESTORES.has(event.type) ||
        (known.awaitingReversal && (!event.at || event.at <= (known.observedAt || '')))))) return null;
    if (order.cancelledAt && known?.status !== 'paid') {
      if (period.startsAt > order.cancelledAt) return null;
      // Keep the event eligible for a retry while the confirmed charge is missing its payment date.
      if (!payment.paymentDate) return { retry: true };
      if (payment.paymentDate > billingDay(order.cancelledAt)) return null;
    }
  }
  const observedAt = !waitingForRestoration && event.at && (!known?.observedAt || event.at > known.observedAt)
    ? event.at : known?.observedAt;
  const { anchorDay, ...dates } = period;
  const paidAnchor = status === 'paid' ? anchorDay : known?.anchorDay;
  const paidBeforeHold = status === 'suspended' && paymentHadPaidCycle(known);
  return { retry: awaitingReversal, payment: { id: payment.id, ...dates, status,
    ...(paidAnchor ? { anchorDay: paidAnchor } : {}),
    ...(paidBeforeHold ? { paidBeforeHold: true } : {}),
    ...(observedAt ? { observedAt } : {}), ...(awaitingReversal ? { awaitingReversal: true } : {}),
    ...(finalRefundPending ? { finalRefundPending: true } : {}) } };
}
