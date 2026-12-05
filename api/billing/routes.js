import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { createAsaasSandbox, normalizeAsaasWebhook } from './asaas.js';
import { billingCycle, billingDay, createBillingStore, seatCycle } from './store.js';

const CHECKOUT_MINUTES = 20;
const CHECKOUT_MS = CHECKOUT_MINUTES * 60_000;
const HOURS_2 = 2 * 60 * 60_000;
const MAX_EVENTS = 3000;
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const REVERSED = new Set(['REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const settled = payment => PAID.has(payment.status) || REVERSED.has(payment.status) || payment.deleted;
const openCheckout = order => ['creating', 'ready', 'review'].includes(order.status);
const endedSubscription = current => !current || current.deleted || ['INACTIVE', 'EXPIRED'].includes(current.status);
const PAYMENT_EVENTS = new Set([
  'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_OVERDUE', 'PAYMENT_DELETED', 'PAYMENT_RESTORED',
  'PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'PAYMENT_REFUND_IN_PROGRESS', 'PAYMENT_REFUND_DENIED',
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL'
]);

export function createPersonalBilling({
  cfg, webhookCfg = cfg, handleTopup = () => false, file, canTrain, readSession, readBody, json, now = Date.now, provider
}) {
  if (!webhookCfg) return { routes: {}, available: () => false, testAccount: () => false, seatPlan: () => null, removeUser() {} };
  const asaas = provider || createAsaasSandbox(webhookCfg);
  const store = createBillingStore(file);
  const budgets = createBudgets({ budgets: { checkout: { max: 8, windowMs: HOURS_2 } }, now });
  let processingEvent = false;

  const testAccount = uid => cfg?.accounts.has(uid) ?? false;
  const available = uid => testAccount(uid) && canTrain(uid);
  const seatPlan = uid => available(uid) ? seatCycle(store.read().orders, uid, now()) : null;
  const ordersOf = uid => store.read().orders.filter(order => order.userId === uid);
  const failure = (res, status, code) => json(res, status, { error: code, code });
  const actor = req => {
    const user = readSession(req);
    return user && available(user.id) ? user : null;
  };
  const activeDraft = order => order.status === 'ready' && order.checkoutUntil > now();

  function snapshot(uid) {
    const orders = ordersOf(uid);
    const order = orders.at(-1);
    const current = seatPlan(uid);
    const activeSubscription = orders.some(item => item.subscriptionId && !item.subscriptionEnded);
    const displayStatus = order && openCheckout(order) && order.checkoutUntil <= now() ? 'reconciling' : order?.status;
    return {
      mode: 'sandbox', plans: cfg.catalog,
      canStartCheckout: !activeSubscription && current.expiresAt <= now() && !orders.some(openCheckout),
      plan: current,
      checkout: order ? {
        planId: order.plan.id, status: displayStatus,
        ...(activeDraft(order) ? { url: order.checkoutUrl } : {})
      } : null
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

  async function verifiedCycle(order, payment) {
    const paid = PAID.has(payment?.status) && !payment.deleted && payment.amountCents === order.plan.amountCents &&
      payment.billingType === 'CREDIT_CARD' && payment.refundedAmountCents === 0 &&
      (!order.subscriptionId || payment.subscriptionId === order.subscriptionId);
    const recorded = order.payments.find(item => item.id === payment?.id);
    // Keep the accepted cycle when a late event reports a changed due date for the same charge.
    if (recorded) return { ...recorded, paid };
    if (!settled(payment) || !payment.subscriptionId || payment.amountCents !== order.plan.amountCents ||
        payment.billingType !== 'CREDIT_CARD') return null;
    let subscriptionEnded;
    if (order.subscriptionId) {
      if (order.subscriptionId !== payment.subscriptionId) return null;
    } else {
      if (!payment.checkoutId || (order.checkoutId ? order.checkoutId !== payment.checkoutId : order.id !== payment.reference)) return null;
      const subscription = await asaas.lookupSubscription(payment.subscriptionId);
      if (!subscription) throw new Error('sandbox subscription has not been reconciled');
      if (subscription.id !== payment.subscriptionId || subscription.amountCents !== order.plan.amountCents ||
          subscription.cycle !== 'MONTHLY' || subscription.billingType !== 'CREDIT_CARD') return null;
      subscriptionEnded = endedSubscription(subscription);
    }
    const cycle = billingCycle(payment.originalDueDate || payment.dueDate, Number(order.day.slice(-2)));
    if (!cycle || cycle.startsAt < billingCycle(order.day).startsAt) return null;
    return { id: payment.id, ...cycle, paid, subscriptionEnded };
  }

  function savePayment(order, eventId, payment, cycle) {
    const { subscriptionEnded, ...entitlement } = cycle;
    updateOrder(order.id, eventId, (draft, orders) => {
      if (orders.some(item => item.id !== draft.id && (
        item.subscriptionId === payment.subscriptionId || item.payments.some(row => row.id === cycle.id) ||
        (!draft.subscriptionId && item.userId === draft.userId && item.subscriptionId && !item.subscriptionEnded)))) {
        draft.status = 'review';
        console.warn('Sandbox billing received a second subscription or a conflicting payment');
        return;
      }
      const existing = draft.payments.findIndex(item => item.id === cycle.id);
      if (existing >= 0) draft.payments[existing] = entitlement;
      else draft.payments.push(entitlement);
      draft.checkoutId ||= payment.checkoutId;
      draft.subscriptionId ||= payment.subscriptionId;
      if (subscriptionEnded !== undefined) draft.subscriptionEnded = subscriptionEnded;
      draft.status = 'paid';
    });
  }

  async function reconcile(event) {
    if (store.read().events.includes(event.id)) return;
    if (event.checkout) {
      const order = byCheckout(event.checkout);
      if (!order) return;
      if (event.type === 'CHECKOUT_CANCELED' || event.type === 'CHECKOUT_EXPIRED') {
        updateOrder(order.id, event.id, draft => {
          if (!draft.subscriptionId && draft.status !== 'review') draft.status = event.type === 'CHECKOUT_CANCELED' ? 'cancelled' : 'expired';
        });
      } else if (event.type === 'CHECKOUT_CREATED') {
        updateOrder(order.id, event.id, draft => { draft.checkoutId ||= event.checkout.id; });
      } else if (event.type === 'CHECKOUT_PAID') {
        if (order.subscriptionId) return;
        const payments = await asaas.listCheckoutPayments(event.checkout.id);
        const confirmed = payments.find(settled);
        if (!confirmed) throw new Error('sandbox checkout is awaiting payment confirmation');
        const cycle = await verifiedCycle(order, confirmed);
        if (cycle) savePayment(order, event.id, confirmed, cycle);
      }
      return;
    }
    if (event.subscription) {
      const order = store.read().orders.find(item => item.subscriptionId === event.subscription.id);
      if (!order) return;
      const current = await asaas.lookupSubscription(event.subscription.id);
      if (!current && event.type !== 'SUBSCRIPTION_DELETED') throw new Error('sandbox subscription unavailable');
      updateOrder(order.id, event.id, draft => {
        draft.subscriptionEnded = endedSubscription(current);
      });
      return;
    }
    if (!event.payment || !PAYMENT_EVENTS.has(event.type)) return;
    const order = byPayment(event.payment);
    if (!order) return;
    const found = await asaas.lookupPayment(event.payment.id);
    const prior = order.payments.find(item => item.id === event.payment.id);
    if (!found) {
      if (event.type !== 'PAYMENT_DELETED') throw new Error('sandbox payment unavailable');
      if (prior) savePayment(order, event.id, { subscriptionId: order.subscriptionId }, { ...prior, paid: false });
      return;
    }
    if (found.id !== event.payment.id || byPayment(found)?.id !== order.id) return;
    const cycle = await verifiedCycle(order, found);
    if (cycle) savePayment(order, event.id, found, cycle);
  }

  const routes = {
    'GET /api/billing/personal': (req, res) => {
      const user = actor(req);
      return user ? json(res, 200, snapshot(user.id)) : failure(res, 404, 'billing-unavailable');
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
        if (!(await handleTopup(event)) && cfg) await reconcile(event);
        return json(res, 200, { ok: true });
      } catch {
        return failure(res, 503, 'billing-retry-event');
      } finally {
        processingEvent = false;
      }
    }
  };

  function removeUser(uid) {
    if (!cfg || !ordersOf(uid).length) return;
    store.write(state => { state.orders = state.orders.filter(order => order.userId !== uid); });
  }
  if (!cfg) {
    delete routes['GET /api/billing/personal'];
    delete routes['POST /api/billing/personal'];
  }
  return { routes, available, testAccount, seatPlan, removeUser };
}
