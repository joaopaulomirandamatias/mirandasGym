import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { createAsaasSandbox, normalizeAsaasWebhook } from './asaas.js';
import { billingCycle, billingDay, createBillingStore, seatCycle } from './store.js';

const CHECKOUT_MINUTES = 20;
const CHECKOUT_MS = CHECKOUT_MINUTES * 60_000;
const HOURS_2 = 2 * 60 * 60_000;
const MAX_EVENTS = 3000;
const OWN_ORDER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const SUSPENDED = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const ADVERSE = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED', 'PAYMENT_REFUND_IN_PROGRESS',
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
const RECEIPTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
const PAYMENT_EVENTS = new Set([...RECEIPTS, ...ADVERSE, 'PAYMENT_OVERDUE']);
const openCheckout = order => ['creating', 'ready', 'review'].includes(order.status);
const hasPaidPeriod = (order, at) => order.payments.some(payment => payment.paid && payment.expiresAt > at);

function paymentStatus(payment) {
  if (payment.refundedAmountCents > 0 || ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(payment.status)) return 'refunded';
  if (payment.deleted || payment.refundPending || SUSPENDED.has(payment.status)) return 'suspended';
  if (PAID.has(payment.status) && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return 'pending';
}

function observeCycle(prior, payment, { matchesPlan, ...cycle }, event) {
  if (prior?.status === 'refunded') return null;
  let status = paymentStatus(payment);
  const older = event.at && prior?.observedAt && event.at < prior.observedAt;
  const waitingForRefund = FINAL_REFUNDS.has(event.type) && status !== 'refunded';
  if (prior?.waitingForRefund && status !== 'refunded' && !waitingForRefund) return null;

  // Hold the seats while Asaas catches up. Keep the adverse event eligible for another delivery.
  const retry = waitingForRefund || (ADVERSE.has(event.type) && (status === 'paid' || status === 'pending'));
  if (retry) {
    if (older && !waitingForRefund) return null;
    status = 'suspended';
  }
  if (!matchesPlan && status !== 'refunded') status = 'suspended';
  if (status === 'pending') return RECEIPTS.has(event.type) || event.type === 'CHECKOUT_PAID' ? { retry: true } : null;
  if (status === 'paid' && (older || (prior?.status === 'suspended' && (!RECEIPTS.has(event.type) ||
      (prior.awaitingReversal && (!event.at || event.at <= (prior.observedAt || ''))))))) return null;

  const observedAt = event.at && (!prior?.observedAt || event.at > prior.observedAt) ? event.at : prior?.observedAt;
  // Keep the existing paid flag for seat and Buddy entitlement readers and for older journals.
  return { retry, cycle: { ...cycle, status, paid: status === 'paid',
    ...(observedAt ? { observedAt } : {}), ...(retry ? { awaitingReversal: true } : {}),
    ...(waitingForRefund ? { waitingForRefund: true } : {}) } };
}

export function createPersonalBilling({
  cfg, webhookCfg = cfg, handleTopup = () => false, file, canTrain, readSession, readBody, json, now = Date.now, provider
}) {
  if (!webhookCfg) return { routes: {}, available: () => false, testAccount: () => false, seatPlan: () => null,
    ownsRenewal: () => false, removeUser() {}, stop() {} };
  const asaas = provider || createAsaasSandbox(webhookCfg);
  const store = createBillingStore(file);
  const budgets = createBudgets({ budgets: { checkout: { max: 8, windowMs: HOURS_2 } }, now });
  const cancellations = new Map();
  let processingEvent = false;

  const testAccount = uid => cfg?.accounts.has(uid) ?? false;
  const available = uid => testAccount(uid) && canTrain(uid);
  const seatPlan = uid => available(uid) ? seatCycle(store.read().orders, uid, now()) : null;
  const ordersOf = uid => store.read().orders.filter(order => order.userId === uid);
  function ownsRenewal(uid) {
    if (!uid) return false;
    try { return store.read().orders.some(order => order.userId === uid && order.subscriptionId && !order.cancelledAt); }
    catch { return false; }
  }
  const failure = (res, status, code) => json(res, status, { error: code, code });
  const actor = req => {
    const user = readSession(req);
    return user && available(user.id) ? user : null;
  };
  const activeDraft = order => order.status === 'ready' && order.checkoutUntil > now();

  function snapshot(uid) {
    const at = now();
    const orders = ordersOf(uid);
    const order = orders.at(-1);
    const current = seatPlan(uid);
    const subscription = orders.findLast(item => item.subscriptionId && (item.cancelRequested || !item.subscriptionEnded)) ||
      (order?.subscriptionId ? order : null);
    const activeSubscription = subscription && (!subscription.subscriptionEnded || subscription.cancelRequested);
    const displayStatus = order && openCheckout(order) && order.checkoutUntil <= at ? 'reconciling' : order?.status;
    return {
      mode: 'sandbox', plans: current ? cfg.catalog : [],
      canStartCheckout: !!current && !activeSubscription && !orders.some(item => openCheckout(item) || hasPaidPeriod(item, at)),
      plan: current || { limit: 0, startsAt: 0, expiresAt: 0 },
      checkout: current && order ? {
        planId: order.plan.id, status: displayStatus,
        ...(activeDraft(order) ? { url: order.checkoutUrl } : {})
      } : null,
      renewal: subscription ? {
        orderId: subscription.id,
        status: subscription.cancelRequested ? 'cancelling' : subscription.cancelledAt ? 'cancelled' :
          subscription.subscriptionEnded ? 'inactive' : 'active',
        canCancel: !subscription.cancelledAt,
      } : null,
    };
  }

  function updateOrder(id, eventId, update) {
    return store.write(state => {
      const order = state.orders.find(item => item.id === id);
      if (!order || (eventId && state.events.includes(eventId))) return;
      update(order, state.orders);
      if (eventId) state.events = [...state.events, eventId].slice(-MAX_EVENTS);
    });
  }

  function byCheckout(checkout) {
    return store.read().orders.find(order => order.checkoutId === checkout.id ||
      (!order.checkoutId && order.id === checkout.reference));
  }

  function byPayment(payment) {
    return store.read().orders.find(order => order.payments.some(item => item.id === payment.id) ||
      (order.subscriptionId && order.subscriptionId === payment.subscriptionId) ||
      (order.checkoutId && order.checkoutId === payment.checkoutId) ||
      (!order.checkoutId && payment.checkoutId && order.id === payment.reference));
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
    const current = store.read().orders.find(order => order.id === id);
    if (!current?.subscriptionId || current.cancelledAt || !current.cancelRequested) return;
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

  async function verifiedCycle(order, payment) {
    if (order.subscriptionId && payment.subscriptionId !== order.subscriptionId) return null;
    const recorded = order.payments.find(item => item.id === payment.id);
    const matchesPlan = payment.amountCents === order.plan.amountCents && payment.billingType === 'CREDIT_CARD';
    // Keep the accepted cycle when a late event reports a changed due date for the same charge.
    if (recorded) {
      return { id: recorded.id, startsAt: recorded.startsAt, expiresAt: recorded.expiresAt, matchesPlan };
    }
    if (!matchesPlan || !payment.subscriptionId) return null;
    let subscription;
    if (!order.subscriptionId) {
      if (!payment.checkoutId || (order.checkoutId ? order.checkoutId !== payment.checkoutId : order.id !== payment.reference)) return null;
      subscription = await asaas.lookupSubscription(payment.subscriptionId);
      if (!subscription) throw new Error('sandbox subscription has not been reconciled');
      if (subscription.id !== payment.subscriptionId || subscription.amountCents !== order.plan.amountCents ||
          subscription.cycle !== 'MONTHLY' || subscription.billingType !== 'CREDIT_CARD') return null;
    }
    const cycle = billingCycle(payment.originalDueDate || payment.dueDate, Number(order.day.slice(-2)));
    if (!cycle || cycle.startsAt < billingCycle(order.day).startsAt) return null;
    return { id: payment.id, ...cycle, subscription, matchesPlan };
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
      // A later event may confirm payment from the current paid period after the renewal was stopped.
      if (draft.cancelledAt && entitlement.paid && !draft.payments[existing]?.paid) {
        if (entitlement.startsAt > draft.cancelledAt || payment.paymentDate > billingDay(draft.cancelledAt)) return;
        if (!payment.paymentDate) throw new Error('sandbox payment date pending');
      }
      if (existing >= 0) draft.payments[existing] = entitlement;
      else draft.payments.push(entitlement);
      draft.checkoutId ||= payment.checkoutId;
      draft.subscriptionId ||= payment.subscriptionId;
      if (subscription) reconcileSubscriptionState(draft, orders, subscription);
      draft.status = 'paid';
    });
  }

  async function reconcileCycle(order, event, payment) {
    const cycle = await verifiedCycle(order, payment);
    if (!cycle) return;
    const prior = order.payments.find(item => item.id === payment.id);
    const observation = observeCycle(prior, payment, cycle, event);
    if (!observation) return;
    if (observation.cycle) savePayment(order, observation.retry ? null : event.id, payment, observation.cycle);
    if (observation.retry) throw new Error('sandbox payment confirmation pending');
  }

  async function reconcile(event) {
    if (store.read().events.includes(event.id)) return;
    if (event.checkout) {
      const order = byCheckout(event.checkout);
      if (!order?.userId) return;
      if (event.type === 'CHECKOUT_CANCELED' || event.type === 'CHECKOUT_EXPIRED') {
        updateOrder(order.id, event.id, draft => {
          if (!draft.subscriptionId && draft.status !== 'review') draft.status = event.type === 'CHECKOUT_CANCELED' ? 'cancelled' : 'expired';
        });
      } else if (event.type === 'CHECKOUT_CREATED') {
        updateOrder(order.id, event.id, draft => { draft.checkoutId ||= event.checkout.id; });
      } else if (event.type === 'CHECKOUT_PAID') {
        if (order.subscriptionId) return;
        const payments = await asaas.listCheckoutPayments(event.checkout.id);
        const confirmed = payments.find(payment => paymentStatus(payment) !== 'pending');
        if (!confirmed) throw new Error('sandbox checkout is awaiting payment confirmation');
        await reconcileCycle(order, event, confirmed);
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
    if (!event.payment || !PAYMENT_EVENTS.has(event.type)) return;
    const order = byPayment(event.payment);
    if (!order?.userId) return;
    const prior = order.payments.find(item => item.id === event.payment.id);
    if (prior?.status === 'refunded') return;
    let found, lookupFailed;
    try { found = await asaas.lookupPayment(event.payment.id); }
    catch { lookupFailed = true; }
    if (!found) {
      const deleted = !lookupFailed && event.type === 'PAYMENT_DELETED';
      if (prior && ADVERSE.has(event.type)) {
        // An authenticated notice can suspend an already verified charge during a lookup outage.
        // Only a successful provider observation (including a deletion 404) can settle the notice.
        await reconcileCycle(order, event, { id: prior.id, subscriptionId: order.subscriptionId,
          amountCents: order.plan.amountCents, billingType: 'CREDIT_CARD', deleted });
      }
      if (!deleted) throw new Error('sandbox payment unavailable');
      return;
    }
    if (found.id !== event.payment.id || byPayment(found)?.id !== order.id) return;
    await reconcileCycle(order, event, found);
  }

  const routes = {
    'GET /api/billing/personal': (req, res) => {
      const user = readSession(req);
      return user && (available(user.id) || ownsRenewal(user.id))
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
        if (open.plan.id === planId && activeDraft(open)) return json(res, 200, snapshot(user.id));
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
          if (draft.status !== 'creating') return;
          draft.status = 'ready';
          draft.checkoutId = created.id;
          draft.checkoutUrl = created.url;
        });
      } catch (err) {
        // Keep the reservation until the hosted checkout has expired. A timed-out request may
        // already have created a checkout and can still be reconciled by the internal reference.
        if ([400, 401, 403, 422].includes(err.upstreamStatus)) {
          updateOrder(order.id, null, draft => { if (!draft.checkoutId) draft.status = 'failed'; });
        }
        return failure(res, 503, 'billing-provider-unavailable');
      }
      return actor(req)?.id === user.id ? json(res, 201, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/personal/cancel': async (req, res) => {
      const user = readSession(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      const body = await readBody(req, { limit: 1024 });
      if (readSession(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      const orderId = body?.orderId;
      if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || typeof orderId !== 'string' ||
          !OWN_ORDER_ID.test(orderId)) return failure(res, 400, 'billing-order-invalid');
      const order = ordersOf(user.id).find(item => item.id === orderId);
      if (!order?.subscriptionId) return failure(res, 404, 'billing-order-unavailable');
      if (!order.cancelledAt && !order.cancelRequested) updateOrder(order.id, null, draft => { draft.cancelRequested = true; });
      try { await cancelWithProvider(order.id); }
      catch { return failure(res, 503, 'billing-provider-unavailable'); }
      return readSession(req)?.id === user.id ? json(res, 200, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/asaas/webhook': async (req, res) => {
      if (!asaas.verifyWebhookToken(req.headers['asaas-access-token'])) return failure(res, 401, 'billing-webhook-unauthorized');
      const body = await readBody(req, { limit: 64 * 1024 });
      let event;
      try { event = normalizeAsaasWebhook(body); }
      catch { return failure(res, 400, 'billing-event-invalid'); }
      if (!event) return json(res, 200, { ok: true });
      if (processingEvent) return failure(res, 503, 'billing-retry-event');
      processingEvent = true;
      try {
        if (!(await handleTopup(event))) await reconcile(event);
        return json(res, 200, { ok: true });
      } catch {
        return failure(res, 503, 'billing-retry-event');
      } finally {
        processingEvent = false;
      }
    }
  };

  function removeUser(uid) {
    if (!ordersOf(uid).length) return;
    store.write(state => {
      state.orders = state.orders.flatMap(order => {
        if (order.userId !== uid) return [order];
        if (!order.subscriptionId || order.cancelledAt) return [];
        return [{ id: order.id, subscriptionId: order.subscriptionId, cancelRequested: true, payments: [] }];
      });
    });
    void retryCancellations();
  }

  let retrying = false;
  async function retryCancellations() {
    if (retrying) return;
    retrying = true;
    try {
      for (const order of store.read().orders.filter(item => item.cancelRequested && item.subscriptionId && !item.cancelledAt)) {
        try { await cancelWithProvider(order.id); }
        catch { console.warn('Could not complete a pending Sandbox Personal subscription cancellation'); }
      }
    } catch { console.warn('Could not read pending Sandbox Personal cancellations'); }
    finally { retrying = false; }
  }

  const sweep = setInterval(() => { void retryCancellations(); }, 5 * 60_000);
  sweep.unref();
  if (!cfg) {
    delete routes['POST /api/billing/personal'];
  }
  return { routes, available, testAccount, seatPlan, ownsRenewal, removeUser, stop() { clearInterval(sweep); budgets.stop(); } };
}
