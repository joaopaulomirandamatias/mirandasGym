import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { asaasSandboxCheckoutUrl, createAsaasSandbox } from './asaas.js';
import { billingCycle, billingDay, createBillingStore } from './store.js';
import { createPersonalSplitStore } from './personal-split-store.js';
import { matchesPersonalSplitRule, matchesPersonalSubscriptionSplit, personalSplitId, personalSplitRule, projectPersonalSplit } from './personal-split-reconciliation.js';

const PREFIX = 'personal_split_';
const CHECKOUT_MINUTES = 20;
const CANCELLATION_SWEEP_MS = 5 * 60_000;
const PAYMENT_RETRY_BATCH = 8;
const CHECKOUT_OUTCOMES = new Set(['CANCELED', 'EXPIRED', 'PAID']);
const CHECKOUT_STATES = new Map([['CHECKOUT_CREATED', 'ACTIVE'], ['CHECKOUT_CANCELED', 'CANCELED'],
  ['CHECKOUT_EXPIRED', 'EXPIRED'], ['CHECKOUT_PAID', 'PAID']]);
const OPEN = new Set(['creating', 'ready', 'pending', 'review']);
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const REVERSED = new Set(['REFUNDED', 'PARTIALLY_REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL', 'DELETED']);
const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const TEMPORARY_REVERSALS = new Set([
  'PAYMENT_REFUND_IN_PROGRESS', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE',
  'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
const REVERSAL_NOTICES = new Set(['PAYMENT_DELETED', ...TEMPORARY_REVERSALS]);
const RECEIPTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']);
const CONFIRMATIONS = new Set(['CHECKOUT_PAID', ...RECEIPTS]);
const CHARGEBACK_STATES = new Set(['CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const SPLIT_AWAITING_SETTLEMENT = new Set(['PENDING', 'PROCESSING', 'AWAITING_CREDIT']);
const SETTLED_SPLIT = new Set(['DONE', 'REFUNDED']);
const TERMINAL_SPLIT = new Set([...SETTLED_SPLIT, 'CANCELLED', 'REFUSED']);
const PAYMENT_SPLIT_DIVERGENCE_FINISHED = 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED';
const SPLIT_DIVERGENCE_BLOCK = 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK';
const SPLIT_DIVERGENCE_FINISHED = 'SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED';
const INCOMPLETE_SPLIT_REFUND = new Set([
  'missing-split-refund-details', 'pending-split-refund', 'incomplete-split-refund', 'unmatched-refund-split',
]);
const splitDoneNotice = event => event.type === 'PAYMENT_SPLIT_DONE' && personalSplitId(event.splitId);
const publicAmounts = charge => ({
  grossCents: charge.grossCents, feesCents: charge.feesCents, netCents: charge.netCents,
  expectedTrainerCents: charge.expectedTrainerCents, expectedIssuerCents: charge.expectedIssuerCents,
  reportedSplitCents: charge.reportedSplitCents,
  customerRefundedCents: charge.customerRefundedCents, trainerRefundedCents: charge.trainerRefundedCents,
  trainerNetCents: charge.trainerNetCents, issuerNetCents: charge.issuerNetCents,
});
const retry = () => new Error('Personal split Sandbox verification pending.');
const sameReference = (item, id) => item.externalReference == null || item.externalReference === id;
const centsMatch = (num, cents) => (typeof num === 'number' || typeof num === 'string') &&
  /^\d+(?:\.\d{1,2})?$/.test(String(num)) && Number(num).toFixed(2) === (cents / 100).toFixed(2);
const contradictsInitialTerms = (order, payment) => payment.installment != null ||
  (payment.billingType != null && payment.billingType !== 'CREDIT_CARD') ||
  (payment.value != null && !centsMatch(payment.value, order.amountCents));
const incompleteInitialTerms = payment => payment.customer == null || payment.subscription == null ||
  payment.billingType == null || payment.value == null || payment.dueDate == null;
const incompleteSubscriptionTerms = subscription => subscription.customer == null || subscription.cycle == null ||
  subscription.billingType == null || subscription.value == null;
const initialCheckoutReview = order => order.review && !order.subscriptionId && !order.initialPaymentId;
const oneKey = (body, key) => body && !Array.isArray(body) && Object.keys(body).length === 1 && personalSplitId(body[key]);
const defaultName = 'Conta indisponível';

function splitMayBeStale(payment, charge, splitId) {
  if (!charge.issues.every(issue => issue === 'missing-personal-split')) return false;
  return !payment.split?.length ||
    (payment.split.length === 1 && charge.splitId === splitId && SPLIT_AWAITING_SETTLEMENT.has(charge.splitStatus));
}

function splitDisabledByDivergence(template, rule) {
  if (!Array.isArray(template) || template.length !== 1) return false;
  const [split] = template;
  return split?.status === 'DISABLED' && split.disabledReason === 'VALUE_DIVERGENCE' &&
    matchesPersonalSplitRule([{ ...split, disabled: false, disabledReason: null }], rule);
}

function reversalConfirmed(event, charge, payment) {
  if (charge.status === 'REFUNDED' && charge.customerRefundedCents === charge.grossCents) return true;
  if (event.type === 'PAYMENT_DELETED') return charge.status === 'DELETED';
  if (event.type === 'PAYMENT_REFUND_IN_PROGRESS') return ['REFUND_REQUESTED', 'REFUND_IN_PROGRESS'].includes(charge.status) ||
    (Array.isArray(payment.refunds) && payment.refunds.some(item => item.status === 'PENDING'));
  return CHARGEBACK_STATES.has(charge.status);
}

function matchesPaymentNotice(notice, order, paymentId) {
  return notice?.id === paymentId && !notice.invalidLink && !notice.invalidReference &&
    (notice.reference == null || notice.reference === order.id) &&
    (notice.checkoutId == null || notice.checkoutId === order.checkoutId) &&
    (notice.subscriptionId == null || notice.subscriptionId === order.subscriptionId) &&
    (notice.amountCents == null || notice.amountCents === order.amountCents) &&
    (notice.billingType == null || notice.billingType === 'CREDIT_CARD');
}

function finalRefundRequirement(event, prior, pending) {
  const saved = pending?.finalRefund;
  if (saved?.full || event.type === 'PAYMENT_REFUNDED') return { full: true };
  if (event.type !== 'PAYMENT_PARTIALLY_REFUNDED' || (saved && pending.eventId === event.id)) return saved;
  const notified = event.payment?.refundedAmountCents;
  const minimumCents = notified > 0 ? notified :
    Math.min(prior?.grossCents ?? Number.MAX_SAFE_INTEGER, (prior?.customerRefundedCents ?? 0) + 1);
  return { minimumCents: Math.max(saved?.minimumCents ?? 0, minimumCents) };
}

function finalRefundConfirmed(expected, charge, prior) {
  const customerRefundConfirmed = !!charge && charge.customerRefundedCents <= charge.grossCents && (expected.full
    ? charge.status === 'REFUNDED' && charge.customerRefundedCents === charge.grossCents
    : charge.customerRefundedCents >= expected.minimumCents);
  if (!customerRefundConfirmed) return false;
  if (prior?.splitId && SETTLED_SPLIT.has(prior.splitStatus) &&
      (charge.splitId !== prior.splitId || !SETTLED_SPLIT.has(charge.splitStatus))) return false;
  return !charge.issues.some(issue => INCOMPLETE_SPLIT_REFUND.has(issue));
}

export function createPersonalSplitRoutes({ cfg, recoveryCfg = cfg, ordersFile, ledgerFile, readSession, readBody, json, linkFor, userById,
  now = Date.now, provider, onError = () => {} }) {
  if (!ordersFile) return { routes: {}, available: () => false, knowsWebhookOrder: () => false, handleWebhook: async () => false, removeUser() {},
    async retryCancellations() {}, async retryPaymentChecks() {}, stop() {} };
  // Confirmed orders and their statement stay readable independently of the provider client.
  const asaas = recoveryCfg && (provider || createAsaasSandbox(recoveryCfg));
  const orders = createBillingStore(ordersFile);
  const ledger = createPersonalSplitStore(ledgerFile);
  const offers = (asaas && cfg?.offers) || new Map();
  const catalog = [...offers.values()];
  const budgets = asaas && createBudgets({ budgets: { checkout: { max: 8, windowMs: 2 * 60 * 60_000 },
    checkoutCancel: { max: 8, windowMs: CANCELLATION_SWEEP_MS } }, now });
  const cancellations = new Map();
  const readOrders = () => orders.read().orders;
  const orderBy = id => readOrders().find(order => order.id === id);
  const activeLink = order => !!order.learnerId && !!order.trainerId && !!order.linkId &&
    linkFor(order.learnerId, order.trainerId) === order.linkId;
  const stillOpen = order => !order.cancelled && !order.closed && (!!order.subscriptionId || OPEN.has(order.status));
  const hasCurrentPayment = order => ledger.chargesOf(order.id).some(charge => {
    if (!PAID.has(charge.status) || charge.customerRefundedCents || charge.issues.length || charge.dueDate > billingDay(now())) return false;
    return billingCycle(charge.dueDate)?.expiresAt > now();
  });
  const matchingOrder = offer => readOrders().find(order => order.learnerId === offer.learnerId && order.trainerId === offer.trainerId &&
    (stillOpen(order) || hasCurrentPayment(order)));
  function checkoutVisible(order) {
    if (order.status !== 'ready' || !order.checkoutUrl || order.checkoutUntil <= now() || order.cancelRequested || !activeLink(order)) return false;
    const offer = offers.get(order.offerId);
    return !!offer && offer.learnerId === order.learnerId && offer.trainerId === order.trainerId &&
      offer.customerId === order.customerId && offer.amountCents === order.amountCents &&
      offer.issuerWalletId === order.issuerWalletId && offer.walletId === order.walletId &&
      offer.fixedCents === order.fixedCents && offer.percentualValue === order.percentualValue;
  }
  const openOrderFor = uid => readOrders().filter(order => order.learnerId === uid);
  const trainerOrdersFor = uid => readOrders().filter(order => order.trainerId === uid);
  const canBuy = uid => catalog.some(offer => offer.learnerId === uid);
  const canViewStatement = uid => catalog.some(offer => offer.trainerId === uid) || trainerOrdersFor(uid).length > 0;
  function available(uid) {
    if (!uid) return false;
    if (catalog.some(offer => offer.learnerId === uid || offer.trainerId === uid)) return true;
    try { return readOrders().some(order => order.learnerId === uid || order.trainerId === uid); }
    catch { return false; }
  }
  const actor = (req, allowed = available) => { const user = readSession(req); return user && allowed(user.id) ? user : null; };
  const fail = (res, status, code) => json(res, status, { error: code, code });
  function nameOf(uid, recordedName) {
    const user = uid && userById(uid);
    return user ? recordedName || user.name || defaultName : defaultName;
  }

  function edit(id, fn) {
    return orders.write(db => {
      const order = db.orders.find(item => item.id === id);
      return order ? fn(order, db.orders) : null;
    });
  }

  function displayStatus(order) {
    if (order.cancelled) return 'cancelled';
    if (order.closed) return 'expired';
    if (order.cancelRequested) return 'cancelling';
    if (order.review || Object.keys(order.pendingChecks || {}).length) return 'review';
    if (order.inactive || order.splitBlocked) return 'suspended';
    if (order.subscriptionId) {
      const charges = ledger.chargesOf(order.id).sort((a, b) => b.dueDate.localeCompare(a.dueDate));
      const effective = charges.find(charge => charge.dueDate <= billingDay(now())) || charges.at(-1);
      if (!effective) return 'pending';
      if (effective.issues.length) return 'review';
      if (REVERSED.has(effective.status) || effective.customerRefundedCents || effective.refunds.some(item => item.status === 'PENDING')) return 'suspended';
      if (PAID.has(effective.status)) return 'active';
      if (effective.status === 'OVERDUE') return 'overdue';
      return 'pending';
    }
    return order.checkoutUntil <= now() ? 'review' : order.status;
  }

  function snapshot(uid) {
    return {
      mode: 'sandbox', providerAvailable: !!asaas,
      offers: catalog.filter(offer => offer.learnerId === uid && linkFor(uid, offer.trainerId))
        .map(offer => ({ id: offer.id, label: offer.label, trainerName: nameOf(offer.trainerId),
          amountCents: offer.amountCents, canStartCheckout: !matchingOrder(offer) })),
      orders: openOrderFor(uid).map(order => ({
        id: order.id, offerId: order.offerId, label: order.label, amountCents: order.amountCents,
        trainerName: nameOf(order.trainerId, order.trainerName), status: displayStatus(order), canCancel: !!asaas && stillOpen(order),
        ...(checkoutVisible(order) ? { checkoutUrl: order.checkoutUrl } : {}),
      })),
      canViewStatement: canViewStatement(uid),
    };
  }

  function statement(uid) {
    const entries = trainerOrdersFor(uid).flatMap(order => ledger.chargesOf(order.id).map(charge => {
      const issues = [...charge.issues];
      if (order.pendingChecks?.[charge.paymentId]) issues.push('verification-pending');
      const amounts = publicAmounts(charge);
      if (issues.length) {
        amounts.trainerNetCents = null;
        amounts.issuerNetCents = null;
      }
      if (order.templateMismatch) issues.push('subscription-split-mismatch');
      return { orderId: order.id, label: order.label, learnerName: nameOf(order.learnerId, order.learnerName),
        paymentId: charge.paymentId, dueDate: charge.dueDate, status: charge.status, splitStatus: charge.splitStatus,
        ...amounts, issues };
    }));
    return { mode: 'sandbox', providerAvailable: !!asaas,
      entries: entries.sort((a, b) => b.dueDate.localeCompare(a.dueDate) || a.paymentId.localeCompare(b.paymentId)) };
  }

  function cancelled(order) {
    order.cancelled = true;
    order.cancelRequested = false;
    delete order.checkoutUrl;
    delete order.checkoutCancelSent;
  }

  function observeCheckoutOutcome(order, status) {
    if (order.subscriptionId || order.checkoutPaid) return;
    if (status === 'PAID') {
      order.checkoutPaid = true;
      order.status = 'pending';
    } else if (order.cancelled || order.closed) return;
    else if (status === 'CANCELED') cancelled(order);
    else if (status === 'EXPIRED') {
      order.closed = true;
      order.cancelRequested = false;
    }
    delete order.checkoutUrl;
    delete order.checkoutCancelSent;
  }

  async function cancelRenewal(order) {
    await asaas.cancelSubscription(order.subscriptionId);
    edit(order.id, draft => { if (draft.subscriptionId === order.subscriptionId) cancelled(draft); });
  }

  async function finishCancellation(id) {
    if (cancellations.has(id)) return cancellations.get(id);
    const order = orderBy(id);
    if (!order?.cancelRequested || order.cancelled || order.closed) return;
    const operation = (async () => {
      if (order.subscriptionId) return cancelRenewal(order);
      if (!order.checkoutId || order.checkoutPaid) return;
      // Old checkoutCancelSent values did not prove cancellation. Only a bound terminal
      // snapshot can settle the request. Coalesce concurrent attempts and bound manual retries.
      if (budgets.take('checkoutCancel', id)) throw retry();
      let result, lookupError;
      try { result = await asaas.cancelCheckout(order.checkoutId); }
      catch (error) { lookupError = error; }
      const current = orderBy(id);
      if (!current) return;
      // A receipt might have bound the subscription while checkout cancellation was in flight.
      if (current.subscriptionId && current.cancelRequested && stillOpen(current)) return cancelRenewal(current);
      if (current.checkoutPaid) return;
      const proven = current.checkoutId === order.checkoutId && result?.id === order.checkoutId &&
        sameReference(result, id) && CHECKOUT_OUTCOMES.has(result.status);
      if (!current.cancelRequested || current.cancelled || current.closed) {
        if (proven && result.status === 'PAID') edit(id, draft => observeCheckoutOutcome(draft, 'PAID'));
        return;
      }
      if (lookupError) throw lookupError;
      if (!proven) throw retry();
      edit(id, draft => observeCheckoutOutcome(draft, result.status));
    })();
    cancellations.set(id, operation);
    try { await operation; }
    finally { cancellations.delete(id); }
  }

  function matchingSubscription(order, subscription) {
    return subscription && subscription.billingType === 'CREDIT_CARD' && subscription.cycle === 'MONTHLY' &&
      subscription.customer === order.customerId && sameReference(subscription, order.id) &&
      centsMatch(subscription.value, order.amountCents);
  }

  async function checkoutCandidate(order, id, knownPayment) {
    // Leave incomplete provider data retryable. A null result means the available terms contradict this order.
    const payment = knownPayment ?? await asaas.lookupPersonalSplitPayment(id);
    if (!payment) return;
    if (payment.id !== id || !sameReference(payment, order.id) || contradictsInitialTerms(order, payment) ||
        (payment.checkoutSession != null && payment.checkoutSession !== order.checkoutId) ||
        (payment.customer != null && payment.customer !== order.customerId) ||
        (payment.subscription != null && (!personalSplitId(payment.subscription) ||
          (order.subscriptionId && payment.subscription !== order.subscriptionId)))) return null;
    if (incompleteInitialTerms(payment)) return;
    const subscription = await asaas.lookupPersonalSplitSubscription(payment.subscription);
    if (!subscription) return;
    if (subscription.id !== payment.subscription || !sameReference(subscription, order.id)) return null;
    if (incompleteSubscriptionTerms(subscription)) return;
    if (!matchingSubscription(order, subscription)) return null;
    if (payment.checkoutSession == null && payment.externalReference == null && subscription.externalReference == null) return;
    return { payment, subscription };
  }

  async function selectCheckoutPayment(order, receiptPayment) {
    const linked = (await asaas.listCheckoutPayments(order.checkoutId))
      .filter(item => item.checkoutId === order.checkoutId);
    // The listing identifies candidates. Mutable terms are verified in each payment detail.
    const ids = new Set(linked.map(item => item.id));
    // The detail can confirm a receipt before the checkout listing includes the payment.
    if (receiptPayment) ids.add(receiptPayment.id);
    if (!ids.size) throw retry();
    const eligible = [];
    let incomplete = 0;
    for (const id of ids) {
      const knownPayment = id === receiptPayment?.id ? receiptPayment : undefined;
      const result = await checkoutCandidate(order, id, knownPayment).catch(() => undefined);
      if (result === undefined) incomplete++;
      else if (result) eligible.push(result);
      if (eligible.length === 2) break;
    }
    if (eligible.length + incomplete > 1) edit(order.id, draft => { draft.review = true; });
    if ((eligible.length < 2 && incomplete) || (receiptPayment && eligible.length > 1)) throw retry();
    return eligible.length === 1 ? eligible[0] : null;
  }

  function checkSubscription(order, subscription) {
    if (subscription.deleted || subscription.status === 'EXPIRED') {
      if (subscription.deleted) cancelled(order);
      else order.closed = true;
      return;
    }
    order.inactive = subscription.status !== 'ACTIVE';
    if (!matchesPersonalSubscriptionSplit(subscription.split, personalSplitRule(order))) {
      order.templateMismatch = true;
      order.cancelRequested = true;
    }
  }

  function observeSubscriptionSplitBlock(order, subscription, { type, at }) {
    const blockNotice = type === SPLIT_DIVERGENCE_BLOCK;
    const expiredBlock = type === SPLIT_DIVERGENCE_FINISHED;
    const rule = personalSplitRule(order);
    const disabled = splitDisabledByDivergence(subscription.split, rule);
    if (!blockNotice && !expiredBlock && !order.splitBlocked && !disabled) return;
    if (at && order.splitStateAt && at < order.splitStateAt) return true;
    if (!sameReference(subscription, order.id) || (subscription.customer && subscription.customer !== order.customerId)) return true;
    if (!subscription.customer) return false;

    const activeWithOriginalTerms = subscription.status === 'ACTIVE' && matchingSubscription(order, subscription);
    const configured = activeWithOriginalTerms && matchesPersonalSubscriptionSplit(subscription.split, rule);
    // A block-finished notice can arrive after the original split was explicitly reactivated.
    if (configured && (type === 'SUBSCRIPTION_UPDATED' || (expiredBlock && subscription.split[0].status === 'ACTIVE'))) {
      delete order.splitBlocked;
      order.inactive = false;
    } else if (expiredBlock) {
      if (!at || at === order.splitStateAt || !activeWithOriginalTerms || !disabled) {
        order.splitBlocked = true;
        return false;
      }
      delete order.splitBlocked;
      checkSubscription(order, subscription);
    } else if (blockNotice || disabled) {
      order.splitBlocked = true;
    } else return true;
    if (at) order.splitStateAt = at;
    return true;
  }

  async function settledSplit(scope, payment, projected, prior, event, older, pendingCheck) {
    if (!PAID.has(projected.status) || projected.customerRefundedCents || projected.refunds.some(refund => refund.status === 'PENDING') ||
        (prior && (REVERSED.has(prior.status) || prior.customerRefundedCents || prior.refunds.some(refund => refund.status === 'PENDING'))) ||
        (pendingCheck && pendingCheck.eventId !== event.id)) return null;

    let split;
    if (splitDoneNotice(event) && !older &&
        (!prior?.splitId || prior.splitId === event.splitId) && !['REFUNDED', 'CANCELLED'].includes(prior?.splitStatus) &&
        splitMayBeStale(payment, projected, event.splitId)) {
      let proof;
      try { proof = await asaas.lookupPersonalPaidSplit(event.splitId); }
      catch { return null; }
      if (proof?.id !== event.splitId || proof.status !== 'DONE' || proof.paymentId !== payment.id ||
          (proof.paymentReference != null && proof.paymentReference !== scope.reference) ||
          !matchesPersonalSplitRule([proof], personalSplitRule(scope))) return null;
      const { id, status, walletId, fixedValue, percentualValue, totalValue } = proof;
      split = { id, status, walletId, fixedValue, percentualValue, totalValue };
    } else if (CONFIRMATIONS.has(event.type) && prior?.splitStatus === 'DONE' && prior.reportedSplitCents != null &&
        prior.issues.length === 0 && PAID.has(prior.status) && (prior.status !== 'RECEIVED' || projected.status === 'RECEIVED') &&
        splitMayBeStale(payment, projected, prior.splitId)) {
      // A receipt can still point at the earlier payment snapshot after the split was verified.
      split = { ...prior.rule, id: prior.splitId, status: 'DONE', totalValue: prior.reportedSplitCents / 100 };
    }
    if (!split) return null;
    const enriched = { ...payment, split: [split] };
    const charge = projectPersonalSplit(scope, enriched);
    return charge.issues.length ? null : { payment: enriched, charge };
  }

  function holdPayment(order, paymentId, event, seen, finalRefund) {
    edit(order.id, draft => {
      draft.pendingChecks = { ...draft.pendingChecks, [paymentId]: {
        eventId: event.id, at: event.at || seen || '', ...(finalRefund ? { finalRefund } : {}),
        ...(splitDoneNotice(event) && !finalRefund ? { splitId: event.splitId } : {}),
      } };
    });
  }

  async function reconcilePayment(order, event, paymentId, { checkoutId: checkoutProof, candidate } = {}) {
    const pending = order.pendingChecks?.[paymentId];
    const prior = ledger.getCharge(paymentId, order.id);
    if (ledger.hasEvent(event.id, paymentId, order.id)) {
      if (pending?.eventId === event.id && (!pending.finalRefund || finalRefundConfirmed(pending.finalRefund, prior))) {
        edit(order.id, draft => { delete draft.pendingChecks[paymentId]; });
      }
      if (order.cancelRequested) await finishCancellation(order.id);
      return;
    }
    const notice = event.payment;
    const temporaryReversal = prior && TEMPORARY_REVERSALS.has(event.type);
    const splitDivergenceFinished = event.type === PAYMENT_SPLIT_DIVERGENCE_FINISHED;
    const splitWasTerminal = splitDivergenceFinished && TERMINAL_SPLIT.has(prior?.splitStatus);
    const seenBeforeLookup = order.observedAt?.[paymentId];
    if (splitDivergenceFinished) {
      const ownsPendingCheck = pending?.eventId === event.id;
      if (!order.subscriptionId || !matchesPaymentNotice(notice, order, paymentId) || notice.installmentLinked ||
          (splitWasTerminal && !ownsPendingCheck) ||
          (prior && notice.dueDate && notice.dueDate !== prior.dueDate) ||
          (event.splitId && prior?.splitId && event.splitId !== prior.splitId) ||
          (event.at && seenBeforeLookup && event.at < seenBeforeLookup) || pending?.finalRefund) return;
      if (pending && !ownsPendingCheck) throw retry();
    }
    if (temporaryReversal && (prior.status === 'REFUNDED' || !matchesPaymentNotice(notice, order, paymentId) ||
        notice.installmentLinked || (notice.dueDate && notice.dueDate !== prior.dueDate) ||
        (event.at && [seenBeforeLookup, pending?.at].some(at => at && event.at < at)))) return;
    const exactReversal = temporaryReversal && order.subscriptionId && prior.subscriptionId === order.subscriptionId &&
      prior.grossCents === order.amountCents && (notice.reference === order.id || notice.subscriptionId === order.subscriptionId);
    if (temporaryReversal && pending?.finalRefund) {
      if (exactReversal && event.at && event.at > pending.at) throw retry();
      return;
    }
    const awaitReversal = exactReversal && (PAID.has(prior.status) || prior.status === 'PARTIALLY_REFUNDED') && event.at &&
      (!seenBeforeLookup || event.at > seenBeforeLookup) && (!pending?.at || event.at > pending.at || pending.eventId === event.id);
    const holdReversal = () => {
      holdPayment(order, paymentId, event, seenBeforeLookup);
      throw retry();
    };

    let payment = candidate?.payment;
    let lookupError;
    if (!payment) {
      try { payment = await asaas.lookupPersonalSplitPayment(paymentId); }
      catch (error) { lookupError = error; }
    }
    const scope = { ...order, reference: order.id };
    if (!payment) {
      if (prior && FINAL_REFUNDS.has(event.type)) {
        holdPayment(order, paymentId, event, order.observedAt?.[paymentId], finalRefundRequirement(event, prior, pending));
        throw retry();
      }
      if (awaitReversal) holdReversal();
      if (prior && !pending && splitDoneNotice(event)) holdPayment(order, paymentId, event, order.observedAt?.[paymentId]);
      if (lookupError) throw lookupError;
      if (event.type !== 'PAYMENT_DELETED' || !prior || !['PENDING', 'OVERDUE', 'DELETED'].includes(prior.status)) throw retry();
      payment = { id: paymentId, subscription: order.subscriptionId, customer: order.customerId,
        billingType: 'CREDIT_CARD', dueDate: prior.dueDate, status: 'PENDING', deleted: true,
        value: prior.grossCents / 100, netValue: prior.netCents == null ? null : prior.netCents / 100 };
    }
    if (payment.id !== paymentId || !sameReference(payment, order.id) ||
        (payment.customer != null && payment.customer !== order.customerId) ||
        (order.subscriptionId && payment.subscription != null && order.subscriptionId !== payment.subscription) ||
        (payment.checkoutSession && order.checkoutId && payment.checkoutSession !== order.checkoutId) ||
        ((temporaryReversal || splitDivergenceFinished) && (contradictsInitialTerms(order, payment) ||
          (prior && payment.dueDate != null && payment.dueDate !== prior.dueDate)))) {
      if (temporaryReversal && pending?.eventId === event.id) {
        edit(order.id, draft => { delete draft.pendingChecks[paymentId]; });
      }
      return;
    }
    if (splitDivergenceFinished && incompleteInitialTerms(payment)) throw retry();
    if (order.subscriptionId && (payment.customer == null || payment.subscription == null ||
        (awaitReversal && incompleteInitialTerms(payment)))) {
      if (!matchesPaymentNotice(event.payment, order, paymentId) || contradictsInitialTerms(order, payment)) return;
      if (!prior && RECEIPTS.has(event.type) &&
          (event.payment.subscriptionId === order.subscriptionId || event.payment.reference === order.id) &&
          (payment.subscription === order.subscriptionId ||
            (payment.customer === order.customerId && payment.externalReference === order.id))) throw retry();
      if (awaitReversal) holdReversal();
      if (!prior || !FINAL_REFUNDS.has(event.type)) return;
      const seen = order.observedAt?.[paymentId];
      const finalRefund = finalRefundRequirement(event, prior, pending);
      if (event.at && seen && event.at < seen && finalRefundConfirmed(finalRefund, prior)) return;
      // Preserve the review until the lookup can confirm the existing charge's customer and subscription.
      holdPayment(order, paymentId, event, seen, finalRefund);
      throw retry();
    }
    if (!order.subscriptionId) {
      if (contradictsInitialTerms(order, payment)) return;
      const checkoutId = checkoutProof || payment.checkoutSession;
      if (checkoutId && ((order.checkoutId ? order.checkoutId !== checkoutId : payment.externalReference !== order.id) ||
          (payment.checkoutSession && payment.checkoutSession !== checkoutId))) return;
      if (!checkoutId || incompleteInitialTerms(payment)) {
        const confirmsPayment = CONFIRMATIONS.has(event.type) || event.type === 'PAYMENT_SPLIT_DONE';
        const matchesOrder = payment.externalReference === order.id ||
          (order.checkoutId && (checkoutId || event.payment?.checkoutId) === order.checkoutId);
        // A verified receipt can arrive while the first payment's checkout or subscription link is still being indexed.
        if (confirmsPayment && matchesOrder) {
          if (splitDoneNotice(event)) holdPayment(order, paymentId, event);
          throw retry();
        }
        return;
      }
      if (!personalSplitId(payment.subscription)) return;
      const verified = candidate ?? await selectCheckoutPayment({ ...order, checkoutId }, payment);
      if (verified?.payment.id !== paymentId) return;
      const { subscription } = verified;
      const accepted = edit(order.id, (draft, all) => {
        if ((draft.subscriptionId && draft.subscriptionId !== payment.subscription) || (draft.checkoutId && draft.checkoutId !== checkoutId) ||
            all.some(other => other.id !== draft.id && (other.subscriptionId === payment.subscription || other.checkoutId === checkoutId))) return false;
        if (initialCheckoutReview(draft)) delete draft.review;
        draft.checkoutId ||= checkoutId;
        draft.subscriptionId = payment.subscription;
        draft.initialPaymentId ||= paymentId;
        draft.status = 'pending';
        if (draft.cancelled || draft.closed || !activeLink(draft) || all.some(other => other.id !== draft.id &&
            other.learnerId === draft.learnerId && other.trainerId === draft.trainerId && stillOpen(other))) {
          draft.cancelled = false;
          draft.closed = false;
          draft.cancelRequested = true;
        }
        checkSubscription(draft, subscription);
        delete draft.checkoutUrl;
        return true;
      });
      if (!accepted) return;
      scope.subscriptionId = payment.subscription;
    }
    let projected = projectPersonalSplit(scope, payment);
    if (splitDivergenceFinished) {
      const expectedSplitId = prior?.splitId || event.splitId;
      const changesTerminal = splitWasTerminal && projected.splitStatus !== prior.splitStatus &&
        !(prior.splitStatus === 'DONE' && projected.splitStatus === 'REFUNDED');
      // Expiry may reach the inbox before the charge reflects the cancellation. A concurrent
      // correction can also have settled this split already, so use the verified current state.
      if (!projected.splitId || (expectedSplitId && expectedSplitId !== projected.splitId) ||
          !matchesPersonalSplitRule(payment.split, personalSplitRule(scope)) || !TERMINAL_SPLIT.has(projected.splitStatus) ||
          changesTerminal || (SETTLED_SPLIT.has(projected.splitStatus) && projected.issues.length)) throw retry();
    }
    const checked = orderBy(order.id);
    const seen = checked?.observedAt?.[paymentId];
    const pendingSince = checked?.pendingChecks?.[paymentId];
    const older = event.at && [seen, pendingSince?.at].some(at => at && event.at < at);
    const finalRefund = finalRefundRequirement(event, prior, pendingSince);
    // A receipt or a transient reversal cannot replace a notice of a completed refund.
    // Resolve the original event against the accumulated refund amount in a verified payment.
    if (finalRefund && !FINAL_REFUNDS.has(event.type)) return;
    if (finalRefund && !finalRefundConfirmed(finalRefund, projected, prior)) {
      if (older && finalRefundConfirmed(finalRefund, prior)) return;
      holdPayment(order, paymentId, event, seen, finalRefund);
      throw retry();
    }
    if (awaitReversal && projected.status === 'REFUNDED' &&
        (projected.issues.length || !finalRefundConfirmed({ full: true }, projected, prior))) holdReversal();
    // An earlier notice can still see the payment snapshot from before the verified split settled.
    if (older && prior?.splitStatus === 'DONE' && prior.reportedSplitCents != null && !prior.issues.length &&
        PAID.has(prior.status) && PAID.has(projected.status) && (prior.status === 'RECEIVED' || projected.status === prior.status) &&
        prior.dueDate === projected.dueDate && prior.grossCents === projected.grossCents && prior.netCents === projected.netCents &&
        !prior.refunds.length && !projected.refunds.length && (!event.splitId || event.splitId === prior.splitId) &&
        splitMayBeStale(payment, projected, prior.splitId)) return;
    const previouslyHeld = CHARGEBACK_STATES.has(prior?.status);
    const stillHeld = CHARGEBACK_STATES.has(projected.status);
    const awaitingReceipt = event.type === 'PAYMENT_RECEIVED' && projected.status === 'CONFIRMED' &&
      (previouslyHeld || pendingSince?.eventId === event.id);
    if (prior && RECEIPTS.has(event.type) && !prior.customerRefundedCents && !projected.customerRefundedCents &&
        (previouslyHeld || PAID.has(prior.status)) && (stillHeld || awaitingReceipt || (previouslyHeld && PAID.has(projected.status)))) {
      const restoresSameCharge = event.at && !older && (!seen || event.at > seen) &&
        matchesPaymentNotice(event.payment, order, paymentId) && projected.grossCents === order.amountCents &&
        projected.dueDate === prior.dueDate;
      if (previouslyHeld && !restoresSameCharge) return;
      if (restoresSameCharge && (stillHeld || awaitingReceipt)) {
        // The receipt can precede the updated charge lookup. Keep the last ledger entry and its observed date.
        holdPayment(order, paymentId, event, seen);
        throw retry();
      }
    }
    const settlement = await settledSplit(scope, payment, projected, prior, event, older, pendingSince);
    if (settlement) {
      payment = settlement.payment;
      projected = settlement.charge;
    }
    const reversed = REVERSED.has(projected.status) || projected.customerRefundedCents > 0 ||
      (Array.isArray(payment.refunds) && payment.refunds.some(item => item?.status === 'PENDING'));
    if (older && prior && !reversed && (REVERSED.has(prior.status) || prior.refunds.some(item => item.status === 'PENDING'))) return;
    // Refund completions are cumulative. Preserve the last known amounts, and temporarily
    // withhold the displayed balance if the notification is ahead of the payment lookup.
    const lostRefund = prior && (projected.customerRefundedCents < prior.customerRefundedCents ||
      projected.trainerRefundedCents < prior.trainerRefundedCents);
    if (lostRefund && older) return;
    const staleReversal = lostRefund || (REVERSAL_NOTICES.has(event.type) && !reversalConfirmed(event, projected, payment) && !older);
    const splitStillPending = !older && (!event.splitId || !projected.splitId || projected.splitId === event.splitId) &&
      ((event.type === 'PAYMENT_SPLIT_DONE' && !['DONE', 'REFUNDED', 'CANCELLED'].includes(projected.splitStatus)) ||
        (event.type === 'PAYMENT_SPLIT_CANCELLED' && !['REFUNDED', 'CANCELLED'].includes(projected.splitStatus)));
    if (staleReversal || splitStillPending ||
        (CONFIRMATIONS.has(event.type) && !PAID.has(projected.status) && !reversed && !older)) {
      const linkedReversal = staleReversal && payment.billingType === 'CREDIT_CARD' && centsMatch(payment.value, order.amountCents);
      if (prior || linkedReversal || (splitStillPending && splitDoneNotice(event))) holdPayment(order, paymentId, event, seen, finalRefund);
      throw retry();
    }
    if (pendingSince && pendingSince.eventId !== event.id && !reversed && (!event.at || event.at <= pendingSince.at)) return;
    const result = await ledger.reconcile({ eventId: event.id, paymentId, contract: scope, loadPayment: async () => payment });
    // A duplicated earlier notification must not clear a later verification hold.
    if (!result.duplicate || pendingSince?.eventId === event.id || (pendingSince && event.at && event.at > pendingSince.at)) {
      edit(order.id, draft => {
        if (draft.pendingChecks) delete draft.pendingChecks[paymentId];
        if (event.at && (!seen || event.at > seen)) draft.observedAt = { ...draft.observedAt, [paymentId]: event.at };
      });
    }
    if (orderBy(order.id)?.cancelRequested) await finishCancellation(order.id);
  }

  async function reconcileCheckoutPayment(order, event) {
    if (order.initialPaymentId) {
      await reconcilePayment(order, event, order.initialPaymentId, { checkoutId: order.checkoutId });
    } else {
      const candidate = await selectCheckoutPayment(order);
      if (candidate) {
        await reconcilePayment(order, event, candidate.payment.id, { checkoutId: order.checkoutId, candidate });
      }
    }
    edit(order.id, draft => {
      if (draft.checkoutPaymentCheck?.eventId === event.id) delete draft.checkoutPaymentCheck;
    });
  }

  async function handleCheckout(order, event) {
    const { checkout } = event;
    if (CHECKOUT_STATES.get(event.type) !== checkout.status || checkout.invalidReference ||
        (checkout.reference ? checkout.reference !== order.id : checkout.id !== order.checkoutId) ||
        (order.checkoutId && checkout.id !== order.checkoutId) || checkout.chargeTypes?.length !== 1 ||
        checkout.chargeTypes[0] !== 'RECURRENT') return;
    const accepted = edit(order.id, (draft, all) => {
      if ((draft.checkoutId && draft.checkoutId !== checkout.id) ||
          all.some(other => other.id !== draft.id && other.checkoutId === checkout.id)) return false;
      draft.checkoutId ||= checkout.id;
      if (checkout.status === 'PAID') draft.checkoutPaymentCheck = { eventId: event.id, at: event.at || '' };
      if (!draft.subscriptionId && !draft.checkoutPaid) {
        if (checkout.status === 'ACTIVE' && !draft.cancelled && !draft.closed) {
          if (activeLink(draft) && !draft.cancelRequested) {
            draft.status = 'ready';
            draft.checkoutUrl ||= asaasSandboxCheckoutUrl(checkout.id);
          } else draft.cancelRequested = true;
        }
        if (CHECKOUT_OUTCOMES.has(checkout.status)) observeCheckoutOutcome(draft, checkout.status);
      }
      return true;
    });
    if (!accepted) return;
    const bound = orderBy(order.id);
    if (checkout.status === 'PAID') await reconcileCheckoutPayment(bound, event);
    else if (bound.cancelRequested) await finishCancellation(order.id);
  }

  function knowsWebhookOrder({ checkout, payment, subscription }) {
    const resource = checkout || payment || subscription;
    if (!resource?.id) return false;
    const snapshot = readOrders();
    if (!snapshot.length) return false;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const subscriptionId = subscription?.id || payment?.subscriptionId;
    const paymentId = payment?.id;
    const fromPayment = paymentId && ledgerFile ? ledger.referenceOf(paymentId) : null;
    const matches = snapshot.filter(order =>
      (resource.reference != null && order.id === resource.reference) || (fromPayment && order.id === fromPayment) ||
      (checkoutId && order.checkoutId === checkoutId) ||
      (subscriptionId && order.subscriptionId === subscriptionId) || (paymentId && order.initialPaymentId === paymentId));
    if (!matches.length) return false;
    const [order] = matches;
    const charge = fromPayment ? ledger.getCharge(paymentId, fromPayment) : null;
    if (matches.length !== 1 || resource.invalidReference || (resource.reference != null && resource.reference !== order.id) ||
        (checkoutId && order.checkoutId && checkoutId !== order.checkoutId) ||
        (subscriptionId && order.subscriptionId && subscriptionId !== order.subscriptionId) ||
        (fromPayment && (fromPayment !== order.id || charge?.paymentId !== paymentId)) ||
        (charge?.subscriptionId && (subscriptionId && subscriptionId !== charge.subscriptionId ||
          order.subscriptionId && order.subscriptionId !== charge.subscriptionId)) ||
        (checkout?.chargeTypes?.length && (checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'RECURRENT'))) {
      throw new Error('Conflicting Sandbox Personal split order references.');
    }
    return true;
  }

  let processing = false;
  async function handleWebhook(event) {
    const { checkout, payment, subscription } = event;
    const reference = (checkout || payment || subscription)?.reference;
    const tagged = reference?.startsWith(PREFIX) === true;
    if (reference && !tagged) return false;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const subscriptionId = subscription?.id || payment?.subscriptionId;
    const snapshot = readOrders();
    if (!snapshot.length) {
      if (!asaas && tagged) throw retry();
      return tagged;
    }
    const fromPayment = payment && ledger.referenceOf(payment.id);
    const matches = snapshot.filter(order => order.id === reference || order.id === fromPayment ||
      (payment && order.initialPaymentId === payment.id) ||
      (checkoutId && order.checkoutId === checkoutId) || (subscriptionId && order.subscriptionId === subscriptionId));
    // Leave recognized events in the shared inbox until canonical verification is available.
    if (!asaas && (tagged || matches.length)) throw retry();
    if (!matches.length) return tagged;
    if (matches.length !== 1) return true;
    const [order] = matches;
    if (processing) throw retry();
    processing = true;
    try {
      if (checkout) await handleCheckout(order, event);
      else if (payment) await reconcilePayment(order, event, payment.id);
      else if (!order.cancelled && subscription?.id === order.subscriptionId) {
        if (subscription.invalidReference || (subscription.reference != null && subscription.reference !== order.id)) return true;
        const result = await asaas.lookupPersonalSplitSubscription(subscription.id);
        const current = orderBy(order.id);
        if (current?.cancelled || current?.subscriptionId !== subscription.id) return true;
        const deletion = event.type === 'SUBSCRIPTION_DELETED';
        if (!result && !deletion) throw retry();
        if (result && (result.id !== subscription.id || (deletion &&
            (result.deleted !== true || !sameReference(result, order.id))))) throw retry();
        const observation = edit(order.id, draft => {
          if (deletion) return cancelled(draft);
          if (!result.deleted && result.status !== 'EXPIRED') {
            const block = observeSubscriptionSplitBlock(draft, result, event);
            if (block !== undefined) return block;
          }
          if (matchingSubscription(draft, result)) checkSubscription(draft, result);
          else {
            draft.review = true;
            draft.cancelRequested = true;
          }
        });
        if (observation === false) throw retry();
        if (orderBy(order.id)?.cancelRequested) await finishCancellation(order.id);
      }
      return true;
    } finally { processing = false; }
  }

  const routes = {
    'GET /api/billing/personal-split': (req, res) => {
      const user = actor(req);
      return user ? json(res, 200, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    },
    'GET /api/billing/personal-split/statement': (req, res) => {
      const user = actor(req);
      return user && canViewStatement(user.id) ? json(res, 200, statement(user.id)) : fail(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/personal-split/checkout': async (req, res) => {
      const user = actor(req, canBuy);
      if (!user) return fail(res, 404, 'billing-unavailable');
      const body = await readBody(req, { limit: 1024 });
      if (actor(req, canBuy)?.id !== user.id) return fail(res, 404, 'billing-unavailable');
      if (!oneKey(body, 'offerId')) return fail(res, 400, 'billing-offer-invalid');
      const offer = offers.get(body.offerId);
      const linkId = offer?.learnerId === user.id && linkFor(user.id, offer.trainerId);
      if (!linkId) return fail(res, 404, 'billing-offer-unavailable');
      const existing = matchingOrder(offer);
      if (existing) return existing.offerId === offer.id && checkoutVisible(existing)
        ? json(res, 200, snapshot(user.id)) : fail(res, 409, 'billing-checkout-pending');
      const wait = budgets.take('checkout', user.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'rate-limited' }, { 'Retry-After': String(wait) });
      const order = { ...offer, offerId: offer.id, id: PREFIX + randomUUID(), linkId, status: 'creating',
        learnerName: nameOf(user.id), trainerName: nameOf(offer.trainerId),
        checkoutUntil: now() + CHECKOUT_MINUTES * 60_000 };
      orders.write(db => { db.orders.push(order); });
      let walletCheck = false;
      try {
        const ownedWallets = await asaas.walletIds();
        if (!ownedWallets.includes(order.issuerWalletId) || ownedWallets.includes(order.walletId) ||
            !activeLink(order) || actor(req, canBuy)?.id !== user.id || orderBy(order.id)?.cancelRequested) {
          edit(order.id, draft => { draft.closed = true; });
          return fail(res, 409, 'billing-offer-unavailable');
        }
        walletCheck = true;
        const callback = { successUrl: cfg.returnUrl, cancelUrl: cfg.returnUrl, expiredUrl: cfg.returnUrl };
        const created = await asaas.createCheckout({ kind: 'subscription', reference: order.id, amountCents: order.amountCents,
          name: order.label, callback, customerId: order.customerId, split: personalSplitRule(order), minutesToExpire: CHECKOUT_MINUTES });
        edit(order.id, draft => {
          if ((draft.checkoutId && draft.checkoutId !== created.id) || draft.subscriptionId || draft.cancelled || draft.closed) return;
          draft.checkoutId = created.id;
          if (!draft.cancelRequested && activeLink(draft)) {
            if (!draft.checkoutPaid) { draft.status = 'ready'; draft.checkoutUrl = created.url; }
          } else draft.cancelRequested = true;
        });
        if (orderBy(order.id)?.cancelRequested) await finishCancellation(order.id);
      } catch (error) {
        if (!walletCheck || [400, 401, 403, 422].includes(error.upstreamStatus)) edit(order.id, draft => {
          if (!draft.checkoutId && !draft.subscriptionId) draft.closed = true;
        });
        return fail(res, 503, 'billing-provider-unavailable');
      }
      return actor(req, canBuy)?.id === user.id ? json(res, 201, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/personal-split/cancel': async (req, res) => {
      const user = actor(req);
      if (!user) return fail(res, 404, 'billing-unavailable');
      const body = await readBody(req, { limit: 1024 });
      if (actor(req)?.id !== user.id) return fail(res, 404, 'billing-unavailable');
      if (!oneKey(body, 'orderId')) return fail(res, 400, 'billing-order-invalid');
      const order = orderBy(body.orderId);
      if (order?.learnerId !== user.id) return fail(res, 404, 'billing-order-unavailable');
      if (stillOpen(order)) {
        if (!asaas) return fail(res, 503, 'billing-provider-unavailable');
        edit(order.id, draft => { draft.cancelRequested = true; delete draft.checkoutUrl; });
        try { await finishCancellation(order.id); }
        catch { return fail(res, 503, 'billing-provider-unavailable'); }
      }
      return actor(req)?.id === user.id ? json(res, 200, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    },
  };

  function removeUser(uid) {
    if (!uid || !readOrders().some(order => order.learnerId === uid || order.trainerId === uid)) return;
    orders.write(db => {
      for (const order of db.orders) {
        if (order.learnerId !== uid && order.trainerId !== uid) continue;
        if (order.learnerId === uid) { order.learnerId = null; delete order.learnerName; }
        if (order.trainerId === uid) { order.trainerId = null; delete order.trainerName; }
        if (stillOpen(order)) order.cancelRequested = true;
        delete order.linkId;
        delete order.checkoutUrl;
      }
    });
    void retryCancellations();
  }

  let sweeping = false;
  async function retryCancellations() {
    if (!asaas || sweeping) return;
    sweeping = true;
    try {
      for (const order of readOrders().filter(stillOpen)) {
        if (!order.cancelRequested && !activeLink(order)) edit(order.id, draft => { draft.cancelRequested = true; });
        if (orderBy(order.id)?.cancelRequested) {
          try { await finishCancellation(order.id); }
          catch { onError('Could not cancel a Personal Sandbox checkout or subscription.'); }
        }
      }
    } catch { onError('Could not read Personal Sandbox subscriptions.'); }
    finally { sweeping = false; }
  }
  function checkoutCheck(order) {
    if (!order?.checkoutId || (order.review && !initialCheckoutReview(order))) return null;
    if (order.checkoutPaymentCheck) return order.checkoutPaymentCheck;
    if (!order.checkoutPaid) return null;
    const charge = ledger.getCharge(order.initialPaymentId, order.id);
    return !charge || charge.status === 'PENDING' ? { eventId: 'recover_' + order.id, at: '' } : null;
  }

  let paymentSweep;
  let paymentOffset = 0;
  async function sweepPaymentChecks() {
    try {
      const tasks = readOrders().flatMap(order => [
        ...(checkoutCheck(order) ? [{ orderId: order.id }] : []),
        ...Object.entries(order.pendingChecks || {}).filter(([, check]) => personalSplitId(check.splitId))
          .map(([paymentId]) => ({ orderId: order.id, paymentId })),
      ]);
      if (!tasks.length) return;
      const start = paymentOffset % tasks.length;
      for (let offset = 0; offset < Math.min(tasks.length, PAYMENT_RETRY_BATCH); offset++) {
        if (processing) return;
        const index = (start + offset) % tasks.length;
        paymentOffset = index + 1;
        const { orderId, paymentId } = tasks[index];
        const order = orderBy(orderId);
        processing = true;
        try {
          if (paymentId) {
            const check = order?.pendingChecks?.[paymentId];
            if (personalSplitId(check?.splitId)) await reconcilePayment(order, {
              id: check.eventId, at: check.at, type: 'PAYMENT_SPLIT_DONE', splitId: check.splitId,
            }, paymentId);
          } else {
            const check = checkoutCheck(order);
            if (check) await reconcileCheckoutPayment(order, { id: check.eventId, at: check.at, type: 'CHECKOUT_PAID' });
          }
        } catch { onError('Could not verify a pending Personal Sandbox checkout or split.'); }
        finally { processing = false; }
      }
    } catch { onError('Could not read pending Personal Sandbox payments.'); }
  }
  async function retryPaymentChecks() {
    if (!asaas) return;
    return (paymentSweep ||= sweepPaymentChecks().finally(() => { paymentSweep = null; }));
  }

  const sweep = asaas && setInterval(() => {
    void retryCancellations();
    void retryPaymentChecks();
  }, CANCELLATION_SWEEP_MS).unref();

  return { routes, available, knowsWebhookOrder, handleWebhook, removeUser, retryCancellations, retryPaymentChecks,
    stop() { clearInterval(sweep); budgets?.stop(); } };
}
