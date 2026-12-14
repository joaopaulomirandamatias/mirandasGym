import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { asaasSandboxCheckoutUrl, createAsaasSandbox, createAsaasWebhookVerifier, normalizeAsaasWebhook } from './asaas.js';
import { createAsaasInbox } from './asaas-inbox.js';
import { billingDay, billingPaymentCycle, createBillingStore, seatCycle } from './store.js';

const CHECKOUT_MINUTES = 20;
const CHECKOUT_MS = CHECKOUT_MINUTES * 60_000;
const HOURS_2 = 2 * 60 * 60_000;
const MAX_EVENTS = 3000;
const CHECKOUT_RETRY_BATCH = 8;
const OWN_ORDER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const SUSPENDED = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const ADVERSE = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED', 'PAYMENT_REFUND_IN_PROGRESS',
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
const RECEIPTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
const PAYMENT_EVENTS = new Set([...RECEIPTS, ...ADVERSE, 'PAYMENT_OVERDUE']);
const openCheckout = order => !order.subscriptionId && ['creating', 'ready', 'review'].includes(order.status);
const canCancelCheckout = order => !!order.checkoutId && !order.checkoutPaid && openCheckout(order);
const needsCheckoutRecovery = order => !!order?.userId && order.checkoutPaid === true && !!order.checkoutId && !order.subscriptionId;
const CHECKOUT_STATUS = new Map([['CHECKOUT_CREATED', 'ACTIVE'], ['CHECKOUT_PAID', 'PAID'],
  ['CHECKOUT_CANCELED', 'CANCELED'], ['CHECKOUT_EXPIRED', 'EXPIRED']]);
const awaitingCheckoutPayment = () => new Error('sandbox checkout is awaiting payment confirmation');
const hasPaidPeriod = (order, at) => order.payments.some(payment => payment.paid && payment.expiresAt > at);
const laterThanObservation = (prior, event) => event.at && (!prior.observedAt || event.at > prior.observedAt);
const orderIdOf = body => body && !Array.isArray(body) && Object.keys(body).length === 1 &&
  typeof body.orderId === 'string' && OWN_ORDER_ID.test(body.orderId) ? body.orderId : null;

function paymentStatus(payment) {
  if (payment.refundedAmountCents > 0 || ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(payment.status)) return 'refunded';
  if (payment.deleted || payment.refundPending || SUSPENDED.has(payment.status)) return 'suspended';
  if (PAID.has(payment.status) && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return 'pending';
}

function observeCycle(prior, payment, { matchesPlan, ...cycle }, event, cancelledAt) {
  if (prior?.status === 'refunded') return null;
  let status = paymentStatus(payment);
  const older = event.at && prior?.observedAt && event.at < prior.observedAt;
  const waitingForRefund = FINAL_REFUNDS.has(event.type) && status !== 'refunded';
  if (prior?.waitingForRefund && status !== 'refunded' && !waitingForRefund) return null;

  const receiptOnHold = (prior?.paid || prior?.status === 'suspended') && matchesPlan &&
    status === 'suspended' && !payment.deleted && RECEIPTS.has(event.type);
  const waitingForRestoration = receiptOnHold && laterThanObservation(prior, event) &&
    (!cancelledAt || cycle.startsAt <= cancelledAt);
  // Leave an already suspended cycle untouched until the provider confirms recovery.
  if (receiptOnHold && prior.status === 'suspended') return waitingForRestoration ? { retry: true } : null;

  // Hold the seats while Asaas catches up. Keep the adverse event eligible for another delivery.
  const retry = !!waitingForRestoration || waitingForRefund || (ADVERSE.has(event.type) && (status === 'paid' || status === 'pending'));
  if (retry) {
    if (older && !waitingForRefund) return null;
    status = 'suspended';
  }
  if (!matchesPlan && status !== 'refunded') status = 'suspended';
  if (status === 'pending') return RECEIPTS.has(event.type) || event.type === 'CHECKOUT_PAID' ? { retry: true } : null;
  if (status === 'paid' && (older || (prior?.status === 'suspended' && (!RECEIPTS.has(event.type) ||
      (prior.awaitingReversal && (!event.at || event.at <= (prior.observedAt || ''))))))) return null;

  const observedAt = !waitingForRestoration && event.at && (!prior?.observedAt || event.at > prior.observedAt)
    ? event.at : prior?.observedAt;
  // Keep the existing paid flag for seat and Buddy entitlement readers and for older journals.
  const { anchorDay, ...dates } = cycle;
  const paidAnchor = status === 'paid' ? anchorDay : prior?.anchorDay;
  return { retry, cycle: { ...dates, status, paid: status === 'paid',
    ...(paidAnchor ? { anchorDay: paidAnchor } : {}),
    ...(observedAt ? { observedAt } : {}), ...(retry ? { awaitingReversal: true } : {}),
    ...(waitingForRefund ? { waitingForRefund: true } : {}) } };
}

export function createPersonalBilling({
  cfg, pilotAccounts = cfg?.accounts, webhookCfg = cfg, webhookIntakeToken, handleTopup = () => false,
  webhookOrderMatchers = [], file,
  canTrain, readSession, readBody, json, now = Date.now, provider, webhookInbox
}) {
  const asaas = provider || (webhookCfg && createAsaasSandbox(webhookCfg));
  const providerAvailable = !!asaas;
  const verifyWebhookToken = asaas ? token => asaas.verifyWebhookToken(token) :
    webhookIntakeToken && webhookInbox && createAsaasWebhookVerifier(webhookIntakeToken);
  const store = createBillingStore(file);
  const budgets = createBudgets({ budgets: { checkout: { max: 8, windowMs: HOURS_2 } }, now });
  const cancellations = new Map();
  const checkoutCancellations = new Map();
  let processingEvent = false;

  async function processWebhook(event) {
    if (processingEvent) throw new Error('Sandbox billing reconciliation is busy');
    processingEvent = true;
    try { if (!(await handleTopup(event))) await reconcile(event); }
    finally { processingEvent = false; }
  }

  const inbox = verifyWebhookToken && webhookInbox ? createAsaasInbox({ ...webhookInbox, process: processWebhook }) : null;
  if (asaas) inbox?.start();

  const testAccount = uid => pilotAccounts?.has(uid) ?? false;
  const available = uid => providerAvailable && cfg?.accounts.has(uid) === true && canTrain(uid);
  const ordersOf = uid => store.read().orders.filter(order => order.userId === uid);
  function seatPlan(uid) {
    if (!canTrain(uid)) return null;
    const orders = ordersOf(uid);
    // A previously managed plan must not revert to the legacy arrangement after it expires.
    if (!available(uid) && !orders.some(order => order.subscriptionId || order.payments.length)) return null;
    return seatCycle(orders, uid, now());
  }
  function hasActiveCycle(uid) {
    try { return (seatPlan(uid)?.limit ?? 0) > 0; }
    catch { return false; }
  }
  const orderBy = id => store.read().orders.find(order => order.id === id);
  function ownsStoredOrder(uid, matches) {
    if (!uid) return false;
    try { return store.read().orders.some(order => order.userId === uid && matches(order)); }
    catch { return false; }
  }
  const ownsRenewal = uid => ownsStoredOrder(uid, order => order.subscriptionId && !order.cancelledAt);
  const ownsCheckout = uid => ownsStoredOrder(uid, openCheckout);
  const failure = (res, status, code) => json(res, status, { error: code, code });
  const actor = req => {
    const user = readSession(req);
    return user && available(user.id) ? user : null;
  };
  const activeDraft = order => order.status === 'ready' && !order.checkoutCancelRequested && order.checkoutUntil > now();
  const samePlan = (ordered, offered) => offered && ordered.id === offered.id && ordered.amountCents === offered.amountCents &&
    ordered.seats === offered.seats && ordered.buddyCredits === offered.buddyCredits;

  function snapshot(uid, managedCheckoutId) {
    const at = now();
    const orders = ordersOf(uid);
    const order = orders.at(-1);
    const current = seatPlan(uid);
    const offers = available(uid) ? cfg.catalog : [];
    const canBuy = offers.length > 0;
    const { buddyCredits, ...seats } = current || { limit: 0, startsAt: 0, expiresAt: 0 };
    const subscription = orders.findLast(item => item.subscriptionId && (item.cancelRequested || !item.subscriptionEnded)) ||
      (order?.subscriptionId ? order : null);
    const activeSubscription = subscription && (!subscription.subscriptionEnded || subscription.cancelRequested);
    let displayStatus = order?.status;
    if (order?.checkoutCancelRequested) displayStatus = 'cancelling';
    else if (order && openCheckout(order) && (order.checkoutPaid || order.checkoutUntil <= at)) displayStatus = 'reconciling';
    return {
      mode: 'sandbox', providerAvailable, plans: offers,
      canStartCheckout: canBuy && !activeSubscription && !orders.some(item => openCheckout(item) || hasPaidPeriod(item, at)),
      plan: { ...seats, ...(testAccount(uid) && buddyCredits ? { buddyCredits } : {}) },
      checkout: order && (canBuy || openCheckout(order) || order.id === managedCheckoutId) ? {
        orderId: order.id, planId: order.plan.id, status: displayStatus, canCancel: providerAvailable && canCancelCheckout(order),
        ...(activeDraft(order) && offers.some(offer => samePlan(order.plan, offer)) ? { url: order.checkoutUrl } : {})
      } : null,
      renewal: subscription ? {
        orderId: subscription.id,
        status: subscription.cancelRequested ? 'cancelling' : subscription.cancelledAt ? 'cancelled' :
          subscription.subscriptionEnded ? 'inactive' : 'active',
        canCancel: providerAvailable && !subscription.cancelledAt,
      } : null,
    };
  }

  function updateOrder(id, eventId, update) {
    return store.write(state => {
      const order = state.orders.find(item => item.id === id);
      if (!order || (eventId && state.events.includes(eventId))) return;
      const result = update(order, state.orders);
      if (eventId) state.events = [...state.events, eventId].slice(-MAX_EVENTS);
      return result;
    });
  }

  function byCheckout(checkout) {
    return store.read().orders.find(order => order.checkoutId === checkout.id ||
      (!order.checkoutId && order.id === checkout.reference));
  }

  function updateCheckoutStatus(order, id, status, eventId = null, verifiedActive = false) {
    return updateOrder(order.id, eventId, (draft, orders) => {
      if ((draft.checkoutId && draft.checkoutId !== id) || orders.some(item => item.id !== draft.id && item.checkoutId === id)) return false;
      draft.checkoutId ||= id;
      if (draft.subscriptionId || draft.checkoutPaid) return true;
      if (status === 'ACTIVE') {
        if (verifiedActive && draft.userId && draft.status === 'creating' && !draft.checkoutCancelRequested && draft.checkoutUntil > now()) {
          draft.checkoutUrl = asaasSandboxCheckoutUrl(id);
          draft.status = 'ready';
        }
        return true;
      }
      if (status === 'PAID') {
        draft.checkoutPaid = true;
        draft.status = 'review';
      } else if (status === 'CANCELED' || status === 'EXPIRED') {
        if (!draft.userId) {
          orders.splice(orders.indexOf(draft), 1);
          return true;
        }
        draft.status = status === 'CANCELED' ? 'cancelled' : 'expired';
      } else return true;
      delete draft.checkoutCancelRequested;
      delete draft.checkoutUrl;
      return true;
    });
  }

  function byPayment(payment) {
    return store.read().orders.find(order => order.payments.some(item => item.id === payment.id) ||
      (order.subscriptionId && order.subscriptionId === payment.subscriptionId) ||
      (order.checkoutId && order.checkoutId === payment.checkoutId) ||
      (!order.checkoutId && payment.checkoutId && order.id === payment.reference));
  }

  const paymentLinkAgrees = (order, payment) => !payment.invalidReference &&
    (!payment.reference || payment.reference === order.id) &&
    (!order.checkoutId || !payment.checkoutId || payment.checkoutId === order.checkoutId) &&
    (!order.subscriptionId || !payment.subscriptionId || payment.subscriptionId === order.subscriptionId);
  const paymentTermsAgree = (order, payment) => paymentLinkAgrees(order, payment) && !payment.invalidLink && !payment.installmentLinked &&
    (payment.billingType == null || payment.billingType === 'CREDIT_CARD') &&
    (payment.amountCents == null || payment.amountCents === order.plan.amountCents);

  function knowsWebhookOrder(event) {
    const { checkout, payment, subscription } = event;
    const { reference } = checkout || payment || subscription;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const subscriptionId = subscription?.id || payment?.subscriptionId;
    const orders = store.read().orders.filter(order => order.id === reference ||
      (checkoutId && order.checkoutId === checkoutId) || (subscriptionId && order.subscriptionId === subscriptionId) ||
      (payment && order.payments.some(item => item.id === payment.id)));
    if (!orders.length) return false;
    const [order] = orders;
    if (orders.length !== 1 || (reference && reference !== order.id) ||
        (checkoutId && order.checkoutId && checkoutId !== order.checkoutId) ||
        (subscriptionId && order.subscriptionId && subscriptionId !== order.subscriptionId) ||
        (checkout?.status && checkout.status !== CHECKOUT_STATUS.get(event.type)) ||
        (checkout?.chargeTypes.length && (checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'RECURRENT'))) {
      throw new Error('Asaas webhook conflicts with a Sandbox Personal order');
    }
    // A subscription notice cannot establish the first link. Payment reconciliation does that.
    return !subscription || order.subscriptionId === subscription.id;
  }

  function knowsWebhookContext(event) {
    const resource = event.checkout || event.payment || event.subscription;
    if (resource.invalidReference || resource.invalidLink) return false;
    return [knowsWebhookOrder, ...webhookOrderMatchers].filter(matches => matches(event) === true).length === 1;
  }

  function recordCancellation(order, orders) {
    if (!order.userId) {
      orders.splice(orders.indexOf(order), 1);
      return;
    }
    order.cancelledAt ||= now();
    order.subscriptionEnded = true;
    delete order.cancelRequested;
  }

  function reconcileSubscriptionState(order, orders, current) {
    if (order.cancelledAt) return;
    if (!current || current.deleted === true || (current.status === 'EXPIRED' && !order.cancelRequested)) {
      recordCancellation(order, orders);
    } else if (['ACTIVE', 'INACTIVE'].includes(current.status)) {
      order.subscriptionEnded = current.status === 'INACTIVE';
    }
  }

  async function cancelWithProvider(id) {
    if (cancellations.has(id)) return cancellations.get(id);
    const current = orderBy(id);
    if (!current?.subscriptionId || current.cancelledAt || !current.cancelRequested) return;
    if (!asaas) throw new Error('sandbox credentials unavailable');
    const operation = (async () => {
      await asaas.cancelSubscription(current.subscriptionId);
      updateOrder(id, null, (order, orders) => {
        if (order.subscriptionId === current.subscriptionId && !order.cancelledAt) recordCancellation(order, orders);
      });
    })();
    cancellations.set(id, operation);
    try { await operation; }
    finally { cancellations.delete(id); }
  }

  async function cancelCheckoutWithProvider(id) {
    if (checkoutCancellations.has(id)) return checkoutCancellations.get(id);
    const order = orderBy(id);
    if (!order?.checkoutCancelRequested || !canCancelCheckout(order)) return;
    if (!asaas) throw new Error('sandbox credentials unavailable');
    const operation = (async () => {
      const result = await asaas.cancelCheckout(order.checkoutId);
      if (result?.id !== order.checkoutId || (result.externalReference != null && result.externalReference !== order.id) ||
          !['CANCELED', 'EXPIRED', 'PAID'].includes(result.status)) throw new Error('sandbox checkout cancellation pending');
      updateCheckoutStatus(order, order.checkoutId, result.status);
    })();
    checkoutCancellations.set(id, operation);
    try { await operation; }
    finally { checkoutCancellations.delete(id); }
  }

  const sameCheckoutPayment = (order, payment) => payment.checkoutId && !payment.invalidReference &&
    (payment.reference == null || payment.reference === order.id) &&
    (order.checkoutId ? payment.checkoutId === order.checkoutId : payment.reference === order.id);

  async function subscriptionForOrder(order, subscriptionId, amountCents, { requireComplete = false } = {}) {
    const subscription = await asaas.lookupSubscription(subscriptionId);
    if (!subscription) throw new Error('sandbox subscription has not been reconciled');
    if (requireComplete) {
      if (subscription.id !== subscriptionId || subscription.invalidReference) throw awaitingCheckoutPayment();
      if ((Number.isSafeInteger(subscription.amountCents) && subscription.amountCents !== amountCents) ||
          (subscription.cycle && subscription.cycle !== 'MONTHLY') ||
          (subscription.billingType && subscription.billingType !== 'CREDIT_CARD') ||
          (subscription.reference && subscription.reference !== order.id)) return null;
      if (!Number.isSafeInteger(subscription.amountCents) || !subscription.cycle || !subscription.billingType) {
        throw awaitingCheckoutPayment();
      }
      return subscription;
    }
    return subscription.id === subscriptionId && subscription.amountCents === amountCents &&
      subscription.cycle === 'MONTHLY' && subscription.billingType === 'CREDIT_CARD' &&
      (subscription.reference == null || subscription.reference === order.id) ? subscription : null;
  }

  async function verifiedSubscription(order, payment, amountCents) {
    if (!sameCheckoutPayment(order, payment) || !payment.subscriptionId) return null;
    return subscriptionForOrder(order, payment.subscriptionId, amountCents);
  }

  async function cancelRemovedAccountPayment(order, payment, confirmedSubscription) {
    if (!order || order.userId || !payment) return;
    if (order.subscriptionId) return cancelWithProvider(order.id);
    if (payment.installmentLinked || payment.billingType !== 'CREDIT_CARD' || payment.amountCents !== order.amountCents) return;
    if (sameCheckoutPayment(order, payment) && paymentStatus(payment) !== 'pending' &&
        !updateCheckoutStatus(order, payment.checkoutId, 'PAID')) return;
    const subscription = confirmedSubscription || await verifiedSubscription(order, payment, order.amountCents);
    if (!subscription) return;
    const accepted = updateOrder(order.id, null, (draft, orders) => {
      if (draft.userId || !sameCheckoutPayment(draft, payment) ||
          (draft.subscriptionId && draft.subscriptionId !== subscription.id) ||
          orders.some(item => item.id !== draft.id && (item.subscriptionId === subscription.id ||
            item.checkoutId === payment.checkoutId || item.payments.some(row => row.id === payment.id)))) return false;
      orders[orders.indexOf(draft)] = { id: draft.id, subscriptionId: subscription.id, cancelRequested: true, payments: [] };
      return true;
    });
    if (accepted) await cancelWithProvider(order.id);
  }

  async function verifiedCycle(order, event, payment, confirmedSubscription) {
    if (order.subscriptionId && (payment.subscriptionId !== order.subscriptionId || !paymentLinkAgrees(order, payment))) return null;
    if (!order.subscriptionId && payment.installmentLinked) return null;
    const recorded = order.payments.find(item => item.id === payment.id);
    const matchesPlan = payment.amountCents === order.plan.amountCents && payment.billingType === 'CREDIT_CARD';
    const recordedCycle = recorded && { id: recorded.id, startsAt: recorded.startsAt, expiresAt: recorded.expiresAt,
      anchorDay: recorded.anchorDay, matchesPlan };
    const restoresUnanchored = recorded && !recorded.paid && !recorded.anchorDay && matchesPlan &&
      RECEIPTS.has(event.type) && paymentStatus(payment) === 'paid';
    // Keep the accepted cycle when a late event reports a changed due date for the same charge.
    if (recordedCycle && !restoresUnanchored) return recordedCycle;
    if (!matchesPlan || !payment.subscriptionId) return null;
    const datedPayment = recorded ? { ...payment, originalDueDate: billingDay(recorded.startsAt) } : payment;
    let cycle = billingPaymentCycle(order, datedPayment, { allowFirstShift: true });
    if (!cycle) return null;
    let subscription;
    if (!order.subscriptionId) {
      subscription = confirmedSubscription || await verifiedSubscription(order, payment, order.plan.amountCents);
      if (!subscription) return null;
    } else if (!order.cancelledAt && (cycle.changedAnchor || cycle.ambiguousAnchor)) {
      subscription = await subscriptionForOrder(order, payment.subscriptionId, order.plan.amountCents);
      if (!subscription || subscription.deleted || subscription.status === 'EXPIRED') return null;
      if (subscription.status === 'ACTIVE' && cycle.ambiguousAnchor) {
        cycle = billingPaymentCycle(order, datedPayment, { nextDueDate: subscription.nextDueDate, allowFirstShift: true });
      } else if (cycle.changedAnchor && subscription.status !== 'ACTIVE' && paymentStatus(payment) === 'paid' &&
          !ADVERSE.has(event.type)) {
        throw new Error('sandbox subscription reactivation pending');
      }
    }
    const { changedAnchor, ambiguousAnchor, ...period } = cycle;
    if (recordedCycle) {
      const samePeriod = period.startsAt === recordedCycle.startsAt && period.expiresAt === recordedCycle.expiresAt;
      return { ...recordedCycle, anchorDay: samePeriod ? period.anchorDay : recordedCycle.anchorDay, subscription };
    }
    return { id: payment.id, ...period, subscription, matchesPlan };
  }

  function savePayment(order, eventId, payment, cycle) {
    const { subscription, ...entitlement } = cycle;
    updateOrder(order.id, eventId, (draft, orders) => {
      if (!draft.userId) return;
      if (orders.some(item => item.id !== draft.id && (
        item.subscriptionId === payment.subscriptionId || item.payments.some(row => row.id === cycle.id) ||
        (!draft.subscriptionId && item.userId === draft.userId && item.subscriptionId && !item.subscriptionEnded)))) {
        draft.status = 'review';
        console.warn('Sandbox billing received a second subscription or a conflicting payment');
        return;
      }
      const existing = draft.payments.findIndex(item => item.id === cycle.id);
      if (existing < 0 && draft.payments.some(row => entitlement.startsAt < row.expiresAt && row.startsAt < entitlement.expiresAt)) {
        draft.status = 'review';
        return;
      }
      // A later event may confirm payment from the current paid period after the renewal was stopped.
      if (draft.cancelledAt && entitlement.paid && !draft.payments[existing]?.paid) {
        if (entitlement.startsAt > draft.cancelledAt || payment.paymentDate > billingDay(draft.cancelledAt)) return;
        if (!payment.paymentDate) throw new Error('sandbox payment date pending');
      }
      if (existing >= 0) draft.payments[existing] = entitlement;
      else draft.payments.push(entitlement);
      draft.checkoutId ||= payment.checkoutId;
      draft.subscriptionId ||= payment.subscriptionId;
      delete draft.checkoutCancelRequested;
      delete draft.checkoutUrl;
      if (subscription) reconcileSubscriptionState(draft, orders, subscription);
      draft.status = 'paid';
    });
  }

  async function reconcileCycle(order, event, payment, confirmedSubscription) {
    if (!payment) return;
    if (!order.userId) return cancelRemovedAccountPayment(order, payment, confirmedSubscription);
    if ((payment.invalidLink || event.payment?.invalidLink) && !ADVERSE.has(event.type)) return;
    const cycle = await verifiedCycle(order, event, payment, confirmedSubscription);
    if (!cycle) return;
    const current = orderBy(order.id);
    if (!current?.userId) return cancelRemovedAccountPayment(current, payment, confirmedSubscription);
    const prior = current.payments.find(item => item.id === payment.id);
    if (prior && RECEIPTS.has(event.type) && (event.payment?.id !== payment.id ||
        !paymentLinkAgrees(current, event.payment) ||
        (payment.checkoutId && event.payment.checkoutId && event.payment.checkoutId !== payment.checkoutId))) return;
    const observation = observeCycle(prior, payment, cycle, event, current.cancelledAt);
    if (!observation) return;
    if (observation.cycle) savePayment(order, observation.retry ? null : event.id, payment, observation.cycle);
    if (observation.retry) throw new Error('sandbox payment confirmation pending');
  }

  async function checkoutPayment(order, direct) {
    const listed = await asaas.listCheckoutPayments(order.checkoutId);
    // The listing can lag the detail endpoint, especially when a payment first becomes confirmed.
    const candidates = new Set(listed.filter(payment => payment.checkoutId === order.checkoutId).map(payment => payment.id));
    if (direct) candidates.add(direct.id);
    if (!candidates.size) throw awaitingCheckoutPayment();
    const amountCents = order.plan?.amountCents ?? order.amountCents;
    let selected;
    for (const id of candidates) {
      const payment = direct?.id === id ? direct : await asaas.lookupPayment(id);
      if (!payment || payment.id !== id) throw awaitingCheckoutPayment();
      if (payment.installmentLinked || (payment.checkoutId && payment.checkoutId !== order.checkoutId) ||
          (payment.reference && payment.reference !== order.id) ||
          (Number.isSafeInteger(payment.amountCents) && payment.amountCents !== amountCents) ||
          (payment.billingType && payment.billingType !== 'CREDIT_CARD')) continue;
      if (!payment.checkoutId || !payment.subscriptionId || payment.invalidReference || payment.invalidLink ||
          !Number.isSafeInteger(payment.amountCents) || !payment.billingType) throw awaitingCheckoutPayment();
      if (order.userId) {
        if (paymentStatus(payment) === 'pending' || (!payment.originalDueDate && !payment.dueDate)) throw awaitingCheckoutPayment();
        if (!billingPaymentCycle(order, payment, { allowFirstShift: true })) continue;
      }
      const subscription = await subscriptionForOrder(order, payment.subscriptionId, amountCents, { requireComplete: true });
      if (!subscription) continue;
      if (selected) throw awaitingCheckoutPayment();
      selected = { payment, subscription };
    }
    return selected || {};
  }

  async function recoverRemovedCheckout(order) {
    if (!order.subscriptionId && !order.checkoutPaid) await cancelCheckoutWithProvider(order.id);
    const current = orderBy(order.id);
    if (current?.subscriptionId) return cancelWithProvider(order.id);
    if (current?.checkoutPaid) {
      const { payment, subscription } = await checkoutPayment(current);
      return cancelRemovedAccountPayment(current, payment, subscription);
    }
  }

  async function reconcile(event) {
    if (store.read().events.includes(event.id)) return;
    if (event.checkout) {
      const { checkout } = event;
      const order = byCheckout(checkout);
      const status = CHECKOUT_STATUS.get(event.type);
      if (!order || !status || (checkout.status && checkout.status !== status) || checkout.invalidReference ||
          (checkout.reference && checkout.reference !== order.id) ||
          (checkout.chargeTypes.length && (checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'RECURRENT'))) return;
      const verifiedActive = checkout.status === 'ACTIVE' && checkout.reference === order.id && checkout.chargeTypes.length === 1;
      const eventId = status === 'PAID' || (!order.userId && status === 'ACTIVE') ? null : event.id;
      if (!updateCheckoutStatus(order, checkout.id, status, eventId, verifiedActive)) return;
      const bound = orderBy(order.id);
      if (!bound) return;
      if (!bound.userId) {
        if (status === 'ACTIVE' || status === 'PAID') await recoverRemovedCheckout(bound);
      } else if (status === 'PAID' && !bound.subscriptionId) {
        const { payment, subscription } = await checkoutPayment(bound);
        await reconcileCycle(bound, event, payment, subscription);
      }
      return;
    }
    if (event.subscription) {
      const order = store.read().orders.find(item => item.subscriptionId === event.subscription.id);
      if (!order || order.cancelledAt) return;
      const current = await asaas.lookupSubscription(event.subscription.id);
      const deletion = event.type === 'SUBSCRIPTION_DELETED';
      if (!current && !deletion) throw new Error('sandbox subscription unavailable');
      if (current && current.id !== order.subscriptionId) throw new Error('sandbox subscription mismatch');
      if (deletion && current && current.deleted !== true) throw new Error('sandbox subscription cancellation pending');
      updateOrder(order.id, event.id, (draft, orders) => reconcileSubscriptionState(draft, orders, current));
      return;
    }
    if (!event.payment) return;
    const linkedOrder = byPayment(event.payment);
    const referencedOrder = !linkedOrder && event.payment.reference && !event.payment.invalidReference
      ? orderBy(event.payment.reference) : null;
    const order = linkedOrder || referencedOrder;
    if (!order || (!PAYMENT_EVENTS.has(event.type) && (order.userId || event.type !== 'PAYMENT_CREATED'))) return;
    if (referencedOrder && !paymentLinkAgrees(order, event.payment)) return;
    if (linkedOrder && !order.userId && order.subscriptionId) return cancelWithProvider(order.id);
    const prior = order.payments.find(item => item.id === event.payment.id);
    if (prior?.status === 'refunded') return;
    const recordedPayment = prior && { id: prior.id, subscriptionId: order.subscriptionId,
      amountCents: order.plan.amountCents, billingType: 'CREDIT_CARD' };
    let found, lookupFailed;
    try { found = await asaas.lookupPayment(event.payment.id); }
    catch { lookupFailed = true; }
    if (!found) {
      const deleted = !lookupFailed && event.type === 'PAYMENT_DELETED';
      if (recordedPayment && ADVERSE.has(event.type)) {
        // An authenticated notice can suspend an already verified charge during a lookup outage.
        // Only a successful provider observation (including a deletion 404) can settle the notice.
        await reconcileCycle(order, event, { ...recordedPayment, deleted });
      }
      if (!deleted) throw new Error('sandbox payment unavailable');
      return;
    }
    if (found.id !== event.payment.id || (referencedOrder && !paymentLinkAgrees(order, found))) return;
    const canonical = byPayment(found);
    if (canonical && canonical.id !== order.id) return;
    const subscriptionMissing = !found.subscriptionId;
    const termsMissing = found.billingType == null || found.amountCents == null || (!prior && !found.originalDueDate && !found.dueDate);
    if (order.userId && order.subscriptionId && (subscriptionMissing || termsMissing) && paymentTermsAgree(order, found)) {
      const noticeMatches = paymentTermsAgree(order, event.payment) &&
        (event.payment.subscriptionId === order.subscriptionId || event.payment.reference === order.id);
      if (noticeMatches && subscriptionMissing && recordedPayment && FINAL_REFUNDS.has(event.type)) {
        await reconcileCycle(order, event, recordedPayment);
        throw new Error('sandbox refund link pending');
      }
      const status = paymentStatus(found);
      const heldCycle = status === 'suspended' && prior?.status === 'suspended';
      if (RECEIPTS.has(event.type) && (heldCycle || subscriptionMissing || status === 'paid' || status === 'pending')) {
        // Keep the original hold while the provider is still missing terms for a later restoration.
        const canRetry = !heldCycle || (!found.deleted && !prior.waitingForRefund && laterThanObservation(prior, event) &&
          (!order.cancelledAt || prior.startsAt <= order.cancelledAt));
        if (noticeMatches && canRetry) throw new Error('sandbox payment detail pending');
        return;
      }
    }
    // A confirmed first charge can appear before Asaas has populated both linkage fields.
    // Retry only with a positive provider-side link and matching terms.
    if (order.userId && !order.subscriptionId && (!found.subscriptionId || !found.checkoutId) &&
        !found.installmentLinked && RECEIPTS.has(event.type) && PAID.has(found.status) && found.amountCents === order.plan.amountCents &&
        found.billingType === 'CREDIT_CARD' && !found.invalidReference &&
        (found.checkoutId ? sameCheckoutPayment(order, found) : found.reference === order.id)) {
      throw new Error('sandbox payment is awaiting its checkout or subscription reference');
    }
    if (!canonical) return;
    // An adverse notice may have bound a suspended/refunded first charge without granting seats.
    const initialPayment = !order.subscriptionId || ((prior || (order.checkoutId && found.checkoutId === order.checkoutId)) &&
      !order.payments.some(payment => payment.paid || payment.anchorDay));
    if (order.userId && initialPayment && !ADVERSE.has(event.type) && paymentStatus(found) === 'paid') {
      if (found.installmentLinked || found.invalidLink || found.amountCents !== order.plan.amountCents ||
          found.billingType !== 'CREDIT_CARD') return;
      if (prior && !found.checkoutId) throw awaitingCheckoutPayment();
      if (!sameCheckoutPayment(order, found)) return;
      // Use a verified direct notice as evidence even if the checkout list still omits its ID.
      if (!order.checkoutPaid && !updateCheckoutStatus(order, found.checkoutId, 'PAID')) return;
      const bound = orderBy(order.id);
      if (!bound) return;
      const { payment, subscription } = await checkoutPayment(bound, found);
      if (payment?.id === found.id) await reconcileCycle(bound, event, payment, subscription);
      return;
    }
    await reconcileCycle(order, event, found);
  }

  const routes = {
    'GET /api/billing/personal': (req, res) => {
      const user = readSession(req);
      return user && (available(user.id) || ownsRenewal(user.id) || ownsCheckout(user.id) || hasActiveCycle(user.id))
        ? json(res, 200, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/personal': async (req, res) => {
      const user = actor(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      const { planId } = await readBody(req, { limit: 8192 });
      if (actor(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      const plan = cfg.catalog.find(item => item.id === planId);
      if (!plan) return failure(res, 400, 'billing-plan-invalid');
      const wait = budgets.take('checkout', user.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'rate-limited' }, { 'Retry-After': String(wait) });
      const open = ordersOf(user.id).find(openCheckout);
      if (open) {
        if (samePlan(open.plan, plan) && activeDraft(open)) return json(res, 200, snapshot(user.id));
        return failure(res, 409, 'billing-checkout-pending');
      }
      if (!snapshot(user.id).canStartCheckout) return failure(res, 409, 'billing-active-subscription');
      const order = {
        id: randomUUID(), userId: user.id, plan, day: billingDay(now()), status: 'creating',
        checkoutUntil: now() + CHECKOUT_MS + 120_000, payments: []
      };
      store.write(state => { state.orders.push(order); });
      try {
        const callback = { successUrl: cfg.returnUrl, cancelUrl: cfg.returnUrl, expiredUrl: cfg.returnUrl };
        const created = await asaas.createCheckout({
          kind: 'subscription', reference: order.id, amountCents: plan.amountCents,
          name: plan.label, callback, minutesToExpire: CHECKOUT_MINUTES, nextDueDate: order.day
        });
        updateOrder(order.id, null, draft => {
          if (draft.status !== 'creating' || (draft.checkoutId && draft.checkoutId !== created.id)) return;
          draft.checkoutId = created.id;
          if (draft.userId) {
            draft.status = 'ready';
            draft.checkoutUrl = created.url;
          }
        });
      } catch (err) {
        // Keep the reservation until the hosted checkout has expired. A timed-out request may
        // already have created a checkout and can still be reconciled by the internal reference.
        if ([400, 401, 403, 422].includes(err.upstreamStatus)) {
          updateOrder(order.id, null, draft => { if (!draft.checkoutId) draft.status = 'failed'; });
        }
        return failure(res, 503, 'billing-provider-unavailable');
      }
      if (!orderBy(order.id)?.userId) void retryCancellations();
      return actor(req)?.id === user.id ? json(res, 201, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/personal/checkout/cancel': async (req, res) => {
      const user = readSession(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      const id = orderIdOf(await readBody(req, { limit: 1024 }));
      if (readSession(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      if (!id) return failure(res, 400, 'billing-order-invalid');
      const order = ordersOf(user.id).find(item => item.id === id);
      if (!order?.checkoutId) return failure(res, 404, 'billing-order-unavailable');
      if (order.subscriptionId || order.checkoutPaid) return failure(res, 409, 'billing-checkout-completed');
      const cancellable = canCancelCheckout(order);
      if (cancellable && !providerAvailable) return failure(res, 503, 'billing-provider-unavailable');
      if (cancellable && !order.checkoutCancelRequested) updateOrder(id, null, draft => {
        draft.checkoutCancelRequested = true;
        delete draft.checkoutUrl;
      });
      let failed = false;
      try { await cancelCheckoutWithProvider(id); }
      catch { failed = true; }
      if (readSession(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      const latest = orderBy(id);
      if (latest?.userId !== user.id) return failure(res, 404, 'billing-order-unavailable');
      if (latest.subscriptionId || latest.checkoutPaid) return failure(res, 409, 'billing-checkout-completed');
      if (failed && canCancelCheckout(latest)) return failure(res, 503, 'billing-provider-unavailable');
      return json(res, 200, snapshot(user.id, id));
    },
    'POST /api/billing/personal/cancel': async (req, res) => {
      const user = readSession(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      const orderId = orderIdOf(await readBody(req, { limit: 1024 }));
      if (readSession(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      if (!orderId) return failure(res, 400, 'billing-order-invalid');
      const order = ordersOf(user.id).find(item => item.id === orderId);
      if (!order?.subscriptionId) return failure(res, 404, 'billing-order-unavailable');
      if (!order.cancelledAt && !providerAvailable) return failure(res, 503, 'billing-provider-unavailable');
      if (!order.cancelledAt && !order.cancelRequested) updateOrder(order.id, null, draft => { draft.cancelRequested = true; });
      try { await cancelWithProvider(order.id); }
      catch { return failure(res, 503, 'billing-provider-unavailable'); }
      return readSession(req)?.id === user.id ? json(res, 200, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/asaas/webhook': async (req, res) => {
      if (!verifyWebhookToken(req.headers['asaas-access-token'])) return failure(res, 401, 'billing-webhook-unauthorized');
      const body = await readBody(req, { limit: 64 * 1024 });
      let event;
      try { event = normalizeAsaasWebhook(body, { strictLinks: !asaas }); }
      catch { return failure(res, 400, 'billing-event-invalid'); }
      if (!event) return json(res, 200, { ok: true });
      try {
        if (inbox) inbox.accept(event, asaas ? undefined : knowsWebhookContext);
        else await processWebhook(event);
        return json(res, 200, { ok: true });
      } catch {
        return failure(res, 503, 'billing-retry-event');
      }
    }
  };

  function removeUser(uid) {
    if (!ordersOf(uid).length) return;
    store.write(state => {
      state.orders = state.orders.flatMap(order => {
        if (order.userId !== uid) return [order];
        if (order.subscriptionId && !order.cancelledAt) {
          return [{ id: order.id, subscriptionId: order.subscriptionId, cancelRequested: true, payments: [] }];
        }
        if (!order.subscriptionId && openCheckout(order)) {
          // Retain only the correlation and terms needed to stop a checkout or its late verified recurrence.
          return [{ id: order.id, amountCents: order.plan.amountCents, status: order.status, payments: [],
            ...(order.checkoutId ? { checkoutId: order.checkoutId } : {}),
            ...(order.checkoutPaid ? { checkoutPaid: true } : { checkoutCancelRequested: true }),
          }];
        }
        return [];
      });
    });
    void retryCancellations();
  }

  let retrying = false;
  async function retryCancellations() {
    if (!asaas || retrying) return;
    retrying = true;
    try {
      for (const order of store.read().orders.filter(item => item.cancelRequested && item.subscriptionId && !item.cancelledAt)) {
        try { await cancelWithProvider(order.id); }
        catch { console.warn('Could not complete a pending Sandbox Personal subscription cancellation'); }
      }
      for (const order of store.read().orders.filter(item => item.checkoutId && !item.subscriptionId &&
          (item.checkoutCancelRequested || (!item.userId && item.checkoutPaid)))) {
        try {
          if (order.userId) await cancelCheckoutWithProvider(order.id);
          else await recoverRemovedCheckout(order);
        } catch { console.warn('Could not complete a pending Sandbox Personal checkout cancellation'); }
      }
    } catch { console.warn('Could not read pending Sandbox Personal cancellations'); }
    finally { retrying = false; }
  }

  let checkoutRecovery;
  let checkoutOffset = 0;
  async function recoverPaidCheckouts() {
    try {
      const pending = store.read().orders.filter(needsCheckoutRecovery);
      if (!pending.length) return;
      const start = checkoutOffset % pending.length;
      for (let offset = 0; offset < Math.min(pending.length, CHECKOUT_RETRY_BATCH); offset++) {
        if (processingEvent) return;
        const index = (start + offset) % pending.length;
        checkoutOffset = index + 1;
        const order = orderBy(pending[index].id);
        if (!needsCheckoutRecovery(order)) continue;
        processingEvent = true;
        try {
          const { payment, subscription } = await checkoutPayment(order);
          const current = orderBy(order.id);
          if (current) await reconcileCycle(current, { type: 'CHECKOUT_PAID' }, payment, subscription);
        } catch { console.warn('Could not verify a pending Sandbox Personal checkout payment'); }
        finally { processingEvent = false; }
      }
    } catch { console.warn('Could not read pending Sandbox Personal checkout payments'); }
  }
  async function retryPendingCheckouts() {
    if (!asaas) return;
    return (checkoutRecovery ||= recoverPaidCheckouts().finally(() => { checkoutRecovery = null; }));
  }

  const sweep = asaas && setInterval(() => {
    void retryCancellations();
    void retryPendingCheckouts();
  }, 5 * 60_000).unref();
  if (!cfg) {
    delete routes['POST /api/billing/personal'];
  }
  if (!verifyWebhookToken) delete routes['POST /api/billing/asaas/webhook'];
  return { routes, available, testAccount, seatPlan, hasActiveCycle, ownsRenewal, ownsCheckout, removeUser, retryPendingCheckouts,
    stop() { inbox?.stop(); clearInterval(sweep); budgets.stop(); } };
}
