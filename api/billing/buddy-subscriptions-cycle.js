import { billingCycle, billingDay } from './store.js';

const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const SUSPENDED = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const RESTORES = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
export const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
export const ADVERSE_PAYMENT = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED',
  'PAYMENT_REFUND_IN_PROGRESS', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE',
  'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
export const CONFIRM_PAYMENT = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']);
export const SUBSCRIPTION_PAYMENT_EVENTS = new Set([...RESTORES, ...ADVERSE_PAYMENT, 'PAYMENT_CREATED',
  'PAYMENT_OVERDUE', 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED']);

function paymentStatus(payment) {
  if (payment.refundedAmountCents > 0 || ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(payment.status)) return 'refunded';
  if (payment.deleted || payment.refundPending || SUSPENDED.has(payment.status)) return 'suspended';
  if (PAID.has(payment.status) && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return 'pending';
}

export function datesForPayment(order, payment, nextDueDate) {
  const due = payment.originalDueDate || payment.dueDate;
  const period = billingCycle(due);
  if (!period || period.startsAt < billingCycle(order.day).startsAt) return null;
  let previous;
  for (const recorded of order.payments) {
    if (recorded.anchorDay && recorded.startsAt < period.startsAt &&
        (!previous || recorded.startsAt > previous.startsAt)) previous = recorded;
  }
  const [year, month, day] = due.split('-').map(Number);
  const anchorDay = previous?.anchorDay ?? Number(order.day.slice(-2));
  const monthEnd = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const linkedRenewal = !!order.subscriptionId && payment.subscriptionId === order.subscriptionId;
  if (day === Math.min(anchorDay, monthEnd)) {
    const anchored = { ...billingCycle(due, anchorDay), anchorDay };
    if (!linkedRenewal || day === anchorDay) return anchored;
    // A short month can hide a schedule change if its charge arrives before the previous month's notice.
    const nextDay = Number(nextDueDate?.slice(-2));
    if (nextDay >= day && nextDay < anchorDay) {
      const adjusted = billingCycle(due, nextDay);
      if (nextDueDate === billingDay(adjusted.expiresAt)) return { ...adjusted, anchorDay: nextDay };
    }
    return { ...anchored, ambiguousAnchor: true };
  }
  // The original schedule still applies when linking the first charge to the checkout.
  return linkedRenewal ? { ...period, anchorDay: day, changedAnchor: true } : null;
}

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
  // Hold the verified cycle while a reversal notification outruns the lookup, even before its first grant.
  // A later confirmed observation can restore a suspended grant, and never a settled refund.
  let awaitingReversal = false;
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
  const observedAt = event.at && (!known?.observedAt || event.at > known.observedAt) ? event.at : known?.observedAt;
  const { anchorDay, ...dates } = period;
  const paidAnchor = status === 'paid' ? anchorDay : known?.anchorDay;
  return { retry: awaitingReversal, payment: { id: payment.id, ...dates, status,
    ...(paidAnchor ? { anchorDay: paidAnchor } : {}),
    ...(observedAt ? { observedAt } : {}), ...(awaitingReversal ? { awaitingReversal: true } : {}),
    ...(finalRefundPending ? { finalRefundPending: true } : {}) } };
}
