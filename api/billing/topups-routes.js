import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { createAsaasSandbox } from './asaas.js';
import { createBillingStore } from './store.js';

const PREFIX = 'buddy_topup_';
const CHECKOUT_MINUTES = 20;
const CHECKOUT_MS = CHECKOUT_MINUTES * 60_000;
const MAX_EVENTS = 3000;
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const HOLD = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const RECEIPTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const ADVERSE = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED', 'PAYMENT_REFUND_IN_PROGRESS',
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
const UNRESOLVED = new Set(['creating', 'ready', 'pending', 'review']);
const SHARED_SOURCES = new Set(['group', 'trainer']);
const VERIFY_AGAIN = Symbol('verify again');
const tagged = item => item?.reference?.startsWith(PREFIX);
const needsTargetReview = order => order.targetUnavailable && SHARED_SOURCES.has(order.target?.source);
const awaitsReview = order => !order.targetUnavailable && !!order.checkoutId && (order.status === 'pending' || order.status === 'review');
const validTargetKey = key => typeof key === 'string' && key.length > 0 && key.length <= 128;
const sameTarget = (order, target) => order.target
  ? order.target.source === target.source && order.target.scopeId === target.scopeId : target.source === 'individual';
const publicPack = ({ id, label, credits, amountCents }) => ({ id, label, credits, amountCents });

function paymentState(payment) {
  if (payment.refundedAmountCents > 0 || payment.status === 'REFUNDED' || payment.status === 'PARTIALLY_REFUNDED') return 'refunded';
  if (payment.deleted || payment.refundPending || HOLD.has(payment.status)) return 'suspended';
  if (PAID.has(payment.status) && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return null;
}

function sameCheckout(order, checkoutId, reference) {
  return !!checkoutId && (!order.checkoutId || order.checkoutId === checkoutId) &&
    (reference ? reference === order.id : order.checkoutId === checkoutId);
}

const retry = () => new Error('Buddy top-up confirmation pending');

/** The shared Asaas handler authenticates and normalizes events before dispatching here. */
export function createBuddyTopups({ cfg, file, readSession, readBody, json, wallet, now = Date.now, provider }) {
  if (!cfg) return { routes: {}, available: () => false, sources: () => [], groupLocked: () => false, hasTargetReview: () => false,
    async handleWebhook() { return false; }, removeUser() {} };
  const asaas = provider || createAsaasSandbox(cfg);
  const store = createBillingStore(file);
  const budgets = createBudgets({ budgets: { checkout: { max: 8, windowMs: 2 * 60 * 60_000 } }, now });
  let processing = false;

  const available = uid => cfg.accounts.has(uid);
  const ordersOf = uid => store.read().orders.filter(order => order.userId === uid);
  const failure = (res, status, code) => json(res, status, { error: code, code });
  const actor = req => {
    const user = readSession(req);
    return user && available(user.id) ? user : null;
  };
  const open = order => !order.targetUnavailable && (awaitsReview(order) || (UNRESOLVED.has(order.status) && order.checkoutUntil > now()));
  const resumable = order => order.status === 'ready' && open(order);
  const catalogFor = source => cfg.catalog.filter(pack => (pack.sources ?? ['individual']).includes(source));
  const packsBySource = Object.fromEntries(['individual', ...SHARED_SOURCES].map(source => [source, catalogFor(source)]));

  function targetsOf(uid) {
    if (!available(uid)) return [];
    const targets = packsBySource.individual.length && wallet.eligible(uid) ? [{ source: 'individual' }] : [];
    if ([...SHARED_SOURCES].some(source => packsBySource[source].length)) {
      for (const target of wallet.sharedTopupTargets?.(uid) ?? []) {
        const { source, scopeId, targetKey } = target;
        if (SHARED_SOURCES.has(source) && packsBySource[source].length && typeof scopeId === 'string' && scopeId && validTargetKey(targetKey)) {
          targets.push({ source, scopeId, targetKey });
        }
      }
    }
    return targets;
  }

  const sources = uid => targetsOf(uid).map(target => target.source);
  const hasTargetReview = uid => available(uid) && ordersOf(uid).some(needsTargetReview);
  const groupLocked = (uid, scopeId) => ordersOf(uid).some(order => order.target?.source === 'group' &&
    order.target.scopeId === scopeId && (open(order) || order.status === 'suspended'));
  const findTarget = (targets, source, targetKey) => targets.find(target => target.source === source && target.targetKey === targetKey);

  function snapshot(uid, targets) {
    const orders = ordersOf(uid);
    if (!targets.length && !orders.some(order => order.target)) return null;
    const latest = orders.at(-1);
    const order = orders.findLast(awaitsReview) || orders.findLast(open) || (latest?.targetUnavailable ? null : latest);
    const targetReview = { total: 0, group: 0, trainer: 0 };
    for (const order of orders) {
      if (needsTargetReview(order)) {
        targetReview.total++;
        targetReview[order.target.source]++;
      }
    }
    const destinations = targets.map(({ source, targetKey }) => ({
      source, ...(targetKey ? { targetKey } : {}), packs: packsBySource[source].map(publicPack)
    }));
    return {
      mode: 'sandbox', packs: destinations.find(target => target.source === 'individual')?.packs ?? [],
      canStartCheckout: !!targets.length && !orders.some(open),
      ...(destinations.some(target => target.source !== 'individual') ? { destinations } : {}),
      ...(targetReview.total ? { targetReview } : {}),
      checkout: order ? {
        packId: order.pack.id, status: UNRESOLVED.has(order.status) && !open(order) ? 'reconciling' : order.status,
        ...(order.target ? { source: order.target.source } : {}),
        ...(resumable(order) && targets.some(target => sameTarget(order, target)) ? { url: order.checkoutUrl } : {}),
      } : null,
    };
  }

  function updateOrder(id, update, event = null) {
    return store.write(state => {
      const order = state.orders.find(item => item.id === id);
      if (!order) return;
      const result = update(order, state.orders);
      if (event && result !== VERIFY_AGAIN) state.events = [...state.events, event.id].slice(-MAX_EVENTS);
      return result;
    });
  }

  function findOrder(event) {
    const { checkout, payment } = event;
    const resource = checkout || payment;
    if (!resource) return null;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const { orders } = store.read();
    const linked = orders.find(order =>
      (checkoutId && order.checkoutId === checkoutId) || (payment && order.paymentId === payment.id));
    return linked || (tagged(resource) ? orders.find(order => order.id === resource.reference) : null);
  }

  function grant(order, active) {
    const proof = { userId: order.userId, orderId: order.id, credits: order.pack.credits, active };
    return order.target ? wallet.setSharedGrant({ ...proof, target: order.target }) : wallet.setGrant(proof);
  }

  function recordTime(order, event) {
    if (event.at && (!order.observedAt || event.at > order.observedAt)) order.observedAt = event.at;
  }

  function observe(orderId, event, payment, checkoutId) {
    const retryNeeded = updateOrder(orderId, (order, orders) => {
      if (order.paymentId && order.paymentId !== payment.id) return;
      if (order.paymentConflict) return;
      if (!sameCheckout(order, checkoutId, payment.reference) || payment.invalidReference ||
          orders.some(item => item.id !== order.id && (item.checkoutId === checkoutId || item.paymentId === payment.id))) return;
      const status = paymentState(payment);
      const finalNotice = FINAL_REFUNDS.has(event.type);
      const matchesPack = payment.detached === true && payment.billingType === 'CREDIT_CARD' &&
        payment.amountCents === order.pack.amountCents;
      if (!matchesPack && !(order.paymentId && (status === 'suspended' || status === 'refunded' || finalNotice || order.finalRefundPending))) {
        if (!order.paymentId) {
          order.checkoutId ||= checkoutId;
          order.status = 'review';
        }
        return;
      }
      if (order.status === 'refunded' && status !== 'refunded') return;
      if (finalNotice && status !== 'refunded') {
        order.checkoutId ||= checkoutId;
        order.paymentId ||= payment.id;
        order.status = 'suspended';
        order.finalRefundPending = true;
        recordTime(order, event);
        return VERIFY_AGAIN;
      }
      if (order.finalRefundPending && status !== 'refunded') {
        // Repair an interruption between persisting the hold and writing to the wallet.
        grant(order, false);
        return;
      }
      if (!status) {
        if (RECEIPTS.has(event.type) || ADVERSE.has(event.type) || event.type === 'CHECKOUT_PAID') throw retry();
        return;
      }
      const older = event.at && order.observedAt && event.at < order.observedAt;
      if (status === 'paid') {
        // The lookup can lag a reversal webhook. An older adverse event after a confirmed
        // restoration is harmless. Hold a verified grant during a new discrepancy without
        // recording the event as settled, so its retry can finish the reconciliation.
        if (ADVERSE.has(event.type)) {
          if (older) return;
          if (order.paymentId) {
            order.status = 'suspended';
            order.reversalPending = true;
            recordTime(order, event);
            return VERIFY_AGAIN;
          }
          throw retry();
        }
        const unresolved = order.reversalPending && (!event.at || !order.observedAt || event.at <= order.observedAt);
        if (order.status === 'suspended' && (older || unresolved || !RECEIPTS.has(event.type))) return;
      }
      // The wallet has its own durable idempotency key. If this file fails to save, a retry
      // reapplies the same desired state instead of incrementing or decrementing a balance.
      const granted = grant(order, status === 'paid');
      order.checkoutId ||= checkoutId;
      order.paymentId = payment.id;
      if (order.target && status === 'paid' && granted === false) {
        order.targetUnavailable = true;
        order.status = 'review';
      } else {
        if (status === 'paid' || status === 'refunded') delete order.targetUnavailable;
        order.status = status;
      }
      delete order.reversalPending;
      delete order.finalRefundPending;
      recordTime(order, event);
    }, event);
    if (retryNeeded === VERIFY_AGAIN) {
      // Persist the hold before changing the wallet. A crash after either write leaves the
      // event retryable and the hold prevents an earlier receipt from undoing the suspension.
      const pending = store.read().orders.find(order => order.id === orderId);
      if (pending) grant(pending, false);
      throw retry();
    }
  }

  async function checkoutEvent(order, event) {
    const checkout = event.checkout;
    if (checkout.invalidReference || !sameCheckout(order, checkout.id, checkout.reference) ||
        checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'DETACHED') return;
    if (event.type !== 'CHECKOUT_PAID') {
      updateOrder(order.id, (draft, orders) => {
        if (!sameCheckout(draft, checkout.id, checkout.reference) || orders.some(item => item.id !== order.id && item.checkoutId === checkout.id)) return;
        draft.checkoutId ||= checkout.id;
        // A delayed checkout status cannot override an observed payment or pending confirmation.
        if (!draft.paymentId && ['creating', 'ready'].includes(draft.status)) {
          if (event.type === 'CHECKOUT_CANCELED' && checkout.status === 'CANCELED') draft.status = 'cancelled';
          if (event.type === 'CHECKOUT_EXPIRED' && checkout.status === 'EXPIRED') draft.status = 'expired';
        }
      }, event);
      return;
    }
    if (checkout.status !== 'PAID') return;
    updateOrder(order.id, (draft, orders) => {
      if (!sameCheckout(draft, checkout.id, checkout.reference) || orders.some(item => item.id !== order.id && item.checkoutId === checkout.id)) return;
      draft.checkoutId ||= checkout.id;
      if (!draft.paymentId && draft.status !== 'review') draft.status = 'pending';
    });
    const current = store.read().orders.find(draft => draft.id === order.id);
    if (!current || current.checkoutId !== checkout.id) return;
    let paymentId = current.paymentId;
    if (!paymentId) {
      const linked = await asaas.listCheckoutPayments(checkout.id);
      const candidates = linked.filter(item => item.checkoutId === checkout.id && paymentState(item));
      if (!candidates.length) throw retry();
      if (candidates.length !== 1) {
        updateOrder(order.id, draft => {
          if (draft.paymentId) return;
          draft.status = 'review';
          draft.paymentConflict = true;
        }, event);
        return;
      }
      paymentId = candidates[0].id;
    }
    const payment = await asaas.lookupPayment(paymentId);
    if (!payment) throw retry();
    if (payment.id === paymentId && payment.checkoutId === checkout.id) observe(order.id, event, payment, checkout.id);
  }

  async function paymentEvent(order, event) {
    const target = event.payment;
    if (!RECEIPTS.has(event.type) && !ADVERSE.has(event.type)) return;
    if (order.paymentId && order.paymentId !== target.id) return;
    let current, lookupError;
    try { current = await asaas.lookupPayment(target.id); }
    catch (error) { lookupError = error; }
    if (!current) {
      if (FINAL_REFUNDS.has(event.type) && order.paymentId === target.id && order.checkoutId) {
        observe(order.id, event, { id: target.id, reference: order.id }, order.checkoutId);
        return;
      }
      if (lookupError) throw lookupError;
      // A confirmed 404 after a deletion only affects a charge already verified for this order.
      if (event.type !== 'PAYMENT_DELETED' || order.paymentId !== target.id || !order.checkoutId) throw retry();
      observe(order.id, event, { id: target.id, reference: order.id, deleted: true }, order.checkoutId);
      return;
    }
    if (current.id === target.id) observe(order.id, event, current, current.checkoutId);
  }

  async function handleWebhook(event) {
    const order = findOrder(event);
    if (!order) return !!tagged(event.checkout || event.payment);
    if (store.read().events.includes(event.id)) return true;
    if (processing) throw retry();
    processing = true;
    try {
      if (event.checkout) await checkoutEvent(order, event);
      else await paymentEvent(order, event);
      return true;
    } finally {
      processing = false;
    }
  }

  const routes = {
    'GET /api/billing/buddy/topups': (req, res) => {
      const user = actor(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      try {
        const state = snapshot(user.id, targetsOf(user.id));
        return state ? json(res, 200, state) : failure(res, 404, 'billing-unavailable');
      }
      catch { return failure(res, 503, 'billing-provider-unavailable'); }
    },
    'POST /api/billing/buddy/topups': async (req, res) => {
      const user = actor(req);
      if (!user) return failure(res, 404, 'billing-unavailable');
      const body = await readBody(req, { limit: 8192 });
      if (actor(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      if (!body || typeof body !== 'object' || Array.isArray(body)) return failure(res, 400, 'billing-pack-invalid');
      const source = Object.hasOwn(body, 'source') ? body.source : 'individual';
      const shared = SHARED_SOURCES.has(source);
      if (shared ? (!validTargetKey(body.targetKey) || Object.keys(body).length !== 3) :
        (source !== 'individual' || Object.hasOwn(body, 'targetKey'))) {
        return failure(res, 400, 'billing-target-invalid');
      }
      const unavailable = () => shared ? failure(res, 409, 'billing-target-changed') : failure(res, 404, 'billing-unavailable');
      let targets, pending;
      try {
        targets = targetsOf(user.id);
        pending = ordersOf(user.id).find(open);
      } catch { return failure(res, 503, 'billing-provider-unavailable'); }
      const target = findTarget(targets, source, shared ? body.targetKey : undefined);
      if (!target) return unavailable();
      const pack = packsBySource[source].find(item => item.id === body.packId);
      if (!pack) return failure(res, 400, 'billing-pack-invalid');
      const wait = budgets.take('checkout', user.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'rate-limited' }, { 'Retry-After': String(wait) });
      if (pending) {
        if (pending.pack.id === pack.id && sameTarget(pending, target) && resumable(pending)) return json(res, 200, snapshot(user.id, targets));
        return failure(res, 409, 'billing-checkout-pending');
      }

      const order = { id: PREFIX + randomUUID(), userId: user.id, pack: publicPack(pack), status: 'creating',
        checkoutUntil: now() + CHECKOUT_MS + 120_000,
        ...(shared ? { target: { source, scopeId: target.scopeId } } : {}) };
      try {
        store.write(state => { state.orders.push(order); });
        const callback = { successUrl: cfg.returnUrl, cancelUrl: cfg.returnUrl, expiredUrl: cfg.returnUrl };
        const created = await asaas.createCheckout({ kind: 'topup', reference: order.id, amountCents: pack.amountCents,
          name: pack.label, callback, minutesToExpire: CHECKOUT_MINUTES });
        updateOrder(order.id, (draft, orders) => {
          if (draft.status !== 'creating') return;
          if (!sameCheckout(draft, created.id, draft.id) || orders.some(item => item.id !== draft.id && item.checkoutId === created.id)) {
            draft.status = 'review';
            return;
          }
          draft.checkoutId = created.id;
          draft.checkoutUrl = created.url;
          draft.status = 'ready';
        });
      } catch (error) {
        // A timeout might already have created the Checkout; retain the reference until expiry.
        if ([400, 401, 403, 422].includes(error.upstreamStatus)) {
          try { updateOrder(order.id, draft => { if (!draft.checkoutId) draft.status = 'failed'; }); }
          catch { /* The reserved checkout can still expire normally. */ }
        }
        return failure(res, 503, 'billing-provider-unavailable');
      }
      if (actor(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      try {
        const currentTargets = targetsOf(user.id);
        const currentTarget = findTarget(currentTargets, source, shared ? body.targetKey : undefined);
        return currentTarget && sameTarget(order, currentTarget) ? json(res, 201, snapshot(user.id, currentTargets)) : unavailable();
      } catch { return failure(res, 503, 'billing-provider-unavailable'); }
    },
  };

  return { routes, available, sources, groupLocked, hasTargetReview, handleWebhook, removeUser(uid) {
    if (ordersOf(uid).length) store.write(state => { state.orders = state.orders.filter(order => order.userId !== uid); });
  } };
}
