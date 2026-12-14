import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { asaasSandboxCheckoutUrl, createAsaasSandbox } from './asaas.js';
import { createBillingStore } from './store.js';

const PREFIX = 'buddy_topup_';
const CHECKOUT_MINUTES = 20;
const CHECKOUT_MS = CHECKOUT_MINUTES * 60_000;
const MAX_EVENTS = 3000;
const PAYMENT_RETRY_BATCH = 8;
const MAX_FIRST_PAYMENT_CANDIDATES = 16;
const PAID = new Set(['CONFIRMED', 'RECEIVED']);
const CARD_ONLY = ['CREDIT_CARD'];
const HOLD = new Set(['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE', 'AWAITING_CHARGEBACK_REVERSAL']);
const RECEIPTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RESTORED', 'PAYMENT_REFUND_DENIED']);
const FINAL_REFUNDS = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const ADVERSE = new Set([...FINAL_REFUNDS, 'PAYMENT_DELETED', 'PAYMENT_REFUND_IN_PROGRESS',
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
const UNRESOLVED = new Set(['creating', 'ready', 'pending', 'review']);
const CHECKOUT_STATES = new Map([['CHECKOUT_CREATED', 'ACTIVE'], ['CHECKOUT_PAID', 'PAID'],
  ['CHECKOUT_CANCELED', 'CANCELED'], ['CHECKOUT_EXPIRED', 'EXPIRED']]);
const SHARED_SOURCES = new Set(['group', 'trainer']);
const VERIFY_AGAIN = Symbol('verify again');
const ACTIVATE = Symbol('activate verified payment');
const DEACTIVATE = Symbol('deactivate interrupted credit');
const tagged = item => item?.reference?.startsWith(PREFIX);
const needsTargetReview = order => order.targetUnavailable && SHARED_SOURCES.has(order.target?.source);
const awaitsReview = order => !order.targetUnavailable && !!order.checkoutId && (order.status === 'pending' || order.status === 'review');
const needsFirstCreditProof = order => !order.paymentId || order.needsFirstCreditProof === true;
const awaitsPayment = order => order && !order.removed && !order.paymentConflict && !!order.checkoutId &&
  !order.firstPaymentCandidatesBlocked && (order.firstDebitPending || order.firstCreditPending || (order.status === 'pending' && !order.paymentId));
const olderNotice = (order, event) => event.at &&
  (event.at < (order.observedAt ?? '') || event.at < (order.firstCreditPending?.at ?? ''));
const blocksRestore = (order, event) => order.status === 'suspended' && (!RECEIPTS.has(event.type) || olderNotice(order, event) ||
  (order.reversalPending && (!event.at || !order.observedAt || event.at <= order.observedAt)));
function abortPendingFirstCredit(order) {
  if (!order.firstCreditPending) return;
  delete order.firstCreditPending;
  order.firstDebitPending = true;
}
const validTargetKey = key => typeof key === 'string' && key.length > 0 && key.length <= 128;
const sameTarget = (order, target) => order.target
  ? order.target.source === target.source && order.target.scopeId === target.scopeId : target.source === 'individual';
const publicPack = ({ id, label, credits, amountCents }) => ({ id, label, credits, amountCents });
const samePack = (stored, offered) => stored.id === offered.id && stored.credits === offered.credits &&
  stored.amountCents === offered.amountCents;
const amountOf = order => order.removed ? order.amountCents : order.pack.amountCents;
function acceptsMethod(order, method) {
  const billingTypes = order.billingTypes ?? CARD_ONLY;
  return (method === 'CREDIT_CARD' || method === 'PIX') && Array.isArray(billingTypes) && billingTypes.includes(method);
}

const matchesPack = (order, payment) => payment.detached === true && acceptsMethod(order, payment.billingType) &&
  payment.amountCents === amountOf(order);

function paymentState(payment) {
  if (payment.refundedAmountCents > 0 || payment.status === 'REFUNDED' || payment.status === 'PARTIALLY_REFUNDED') return 'refunded';
  if (payment.deleted || payment.refundPending || HOLD.has(payment.status)) return 'suspended';
  const paid = payment.billingType === 'PIX' ? payment.status === 'RECEIVED' : PAID.has(payment.status);
  if (paid && payment.refundedAmountCents === 0 && payment.refundsValid !== false) return 'paid';
  return null;
}

function sameCheckout(order, checkoutId, reference) {
  return !!checkoutId && (!order.checkoutId || order.checkoutId === checkoutId) &&
    (reference ? reference === order.id : order.checkoutId === checkoutId);
}

function awaitingCheckoutLink(order, payment, knownCheckoutId) {
  return !payment.checkoutId && !payment.invalidReference && !payment.invalidLink && matchesPack(order, payment) &&
    (payment.reference ? payment.reference === order.id : !!knownCheckoutId && knownCheckoutId === order.checkoutId);
}

function incompatibleFirstPayment(order, payment) {
  return (payment.checkoutId && payment.checkoutId !== order.checkoutId) ||
    (payment.reference && payment.reference !== order.id) || payment.detached === false ||
    (payment.billingType && !acceptsMethod(order, payment.billingType)) ||
    (payment.amountCents != null && payment.amountCents !== amountOf(order));
}

function conflictingPaymentNotice(order, payment, checkoutId = order.checkoutId) {
  return payment.invalidReference || payment.invalidLink || payment.detached === false ||
    (payment.reference && payment.reference !== order.id) ||
    (checkoutId && payment.checkoutId && payment.checkoutId !== checkoutId);
}

function incompleteReceiptTerms(order, payment, notice) {
  if (payment.amountCents != null && payment.billingType != null) return false;
  const checkoutId = payment.checkoutId || order.checkoutId || notice.checkoutId;
  const knownPayment = order.paymentId === payment.id;
  const scope = { ...order, checkoutId };
  return sameCheckout(order, checkoutId, payment.reference) &&
    (knownPayment || payment.checkoutId === checkoutId || payment.reference === order.id) &&
    (knownPayment || notice.checkoutId === checkoutId || notice.reference === order.id) &&
    !payment.invalidReference && !payment.invalidLink && !notice.invalidReference && !notice.invalidLink &&
    !incompatibleFirstPayment(scope, payment) && !incompatibleFirstPayment(scope, notice);
}

const retry = () => new Error('Buddy top-up confirmation pending');

/** The shared Asaas handler authenticates and normalizes events before dispatching here. */
export function createBuddyTopups({ cfg, recoveryCfg = cfg, file, readSession, readBody, json, wallet, now = Date.now,
  provider, onError = message => console.warn(message) }) {
  if (!file && !cfg) return { routes: {}, available: () => false, sources: () => [], groupLocked: () => false, hasTargetReview: () => false,
    canViewOrder: () => false, knowsWebhookOrder: () => false,
    async handleWebhook() { return false; }, async retryRemovedCheckouts() {}, async retryPendingCheckouts() {}, removeUser() {}, stop() {} };
  const asaas = provider || (recoveryCfg && createAsaasSandbox(recoveryCfg));
  const store = createBillingStore(file);
  const budgets = asaas && cfg && createBudgets({ budgets: { checkout: { max: 8, windowMs: 2 * 60 * 60_000 } }, now });
  const checkoutTasks = new Map();
  let processing = false;

  const available = uid => !!asaas && cfg?.accounts.has(uid) === true;
  const ordersOf = uid => store.read().orders.filter(order => order.userId === uid);
  const orderBy = id => store.read().orders.find(order => order.id === id);
  const failure = (res, status, code) => json(res, status, { error: code, code });
  const actor = req => {
    const user = readSession(req);
    return user && available(user.id) ? user : null;
  };
  const open = order => !order.targetUnavailable && (awaitsReview(order) || (UNRESOLVED.has(order.status) && order.checkoutUntil > now()));
  const resumable = order => order.status === 'ready' && open(order);
  const catalogFor = source => (cfg?.catalog ?? []).filter(pack => (pack.sources ?? ['individual']).includes(source));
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
  const hasTargetReview = uid => !!uid && ordersOf(uid).some(needsTargetReview);
  const groupLocked = (uid, scopeId) => !!uid && ordersOf(uid).some(order => order.target?.source === 'group' &&
    order.target.scopeId === scopeId && (open(order) || order.status === 'suspended'));
  const findTarget = (targets, source, targetKey) => targets.find(target => target.source === source && target.targetKey === targetKey);

  function orderForDisplay(orders) {
    const latest = orders.at(-1);
    return orders.findLast(awaitsReview) || orders.findLast(open) || (latest?.targetUnavailable ? null : latest);
  }
  const canViewOrder = uid => !!uid && !!orderForDisplay(ordersOf(uid));

  function snapshot(uid, targets) {
    const orders = ordersOf(uid);
    if (!targets.length && !orders.length) return null;
    const order = orderForDisplay(orders);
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
      mode: 'sandbox', providerAvailable: !!asaas, packs: destinations.find(target => target.source === 'individual')?.packs ?? [],
      canStartCheckout: !!targets.length && !orders.some(open),
      ...(destinations.some(target => target.source !== 'individual') ? { destinations } : {}),
      ...(targetReview.total ? { targetReview } : {}),
      checkout: order ? {
        packId: order.pack.id, packLabel: order.pack.label,
        status: UNRESOLVED.has(order.status) && !open(order) ? 'reconciling' : order.status,
        ...(order.target ? { source: order.target.source } : {}),
        ...(resumable(order) && targets.some(target => sameTarget(order, target) &&
          packsBySource[target.source].some(pack => samePack(order.pack, pack))) ? { url: order.checkoutUrl } : {}),
      } : null,
    };
  }

  function updateOrder(id, update, event = null) {
    return store.write(state => {
      const order = state.orders.find(item => item.id === id);
      if (!order) return;
      const result = update(order, state.orders);
      if (event?.id && result !== VERIFY_AGAIN && result !== ACTIVATE && result !== DEACTIVATE) {
        state.events = [...state.events, event.id].slice(-MAX_EVENTS);
      }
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

  // Admission to the durable inbox during a pause uses only existing local links.
  function knowsWebhookOrder({ checkout, payment, subscription }) {
    const resource = checkout || payment || subscription;
    if (!file || !resource?.id) return false;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const paymentId = payment?.id;
    const matches = store.read().orders.filter(order =>
      (resource.reference != null && order.id === resource.reference) || (checkoutId && order.checkoutId === checkoutId) ||
      (paymentId && order.paymentId === paymentId));
    if (!matches.length) return false;
    const [order] = matches;
    if (matches.length !== 1 || resource.invalidReference || (resource.reference != null && resource.reference !== order.id) ||
        (checkoutId && order.checkoutId && checkoutId !== order.checkoutId) ||
        (paymentId && order.paymentId && paymentId !== order.paymentId) ||
        subscription || payment?.subscriptionId || payment?.detached === false ||
        (checkout?.chargeTypes?.length && (checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'DETACHED'))) {
      throw new Error('Conflicting Sandbox Buddy top-up order references.');
    }
    return true;
  }

  function grant(order, active) {
    if (order.removed) return;
    const proof = { userId: order.userId, orderId: order.id, credits: order.pack.credits, active };
    return order.target ? wallet.setSharedGrant({ ...proof, target: order.target }) : wallet.setGrant(proof);
  }

  function recordTime(order, event) {
    if (event.at && (!order.observedAt || event.at > order.observedAt)) order.observedAt = event.at;
  }

  function finishFirstDebit(orderId, event) {
    if (!orderBy(orderId)?.firstDebitPending) return;
    updateOrder(orderId, draft => {
      if (!draft.firstDebitPending || draft.removed) return;
      grant(draft, false);
      delete draft.firstDebitPending;
    }, event);
  }

  function observe(orderId, event, payment, checkoutId, { lookupUnconfirmed = false, firstCreditVerified = false } = {}) {
    finishFirstDebit(orderId);
    const retryNeeded = updateOrder(orderId, (order, orders) => {
      if (order.paymentId && order.paymentId !== payment.id) return;
      if (order.paymentConflict) return;
      if (!order.removed && !ADVERSE.has(event.type) && (payment.invalidLink || event.payment?.invalidLink)) return;
      if (!sameCheckout(order, checkoutId, payment.reference) || payment.invalidReference ||
          orders.some(item => item.id !== order.id && (item.checkoutId === checkoutId || item.paymentId === payment.id))) return;
      const status = paymentState(payment);
      const finalNotice = FINAL_REFUNDS.has(event.type);
      const validPack = matchesPack(order, payment);
      if (order.removed) {
        if (order.status === 'refunded') return;
        if (!validPack) {
          if (order.status === 'awaiting-payment' && status) order.status = 'payment-conflict';
          return;
        }
        const fullyRefunded = status === 'refunded' &&
          (payment.status === 'REFUNDED' || payment.refundedAmountCents === order.amountCents);
        const refundConfirmed = event.type === 'PAYMENT_REFUNDED' ? fullyRefunded : status === 'refunded';
        if (!status || (status === 'paid' && ADVERSE.has(event.type)) || (finalNotice && !refundConfirmed)) throw retry();
        order.checkoutId ||= checkoutId;
        order.paymentId ||= payment.id;
        order.status = fullyRefunded ? 'refunded' : 'payment-review';
        return;
      }
      if (!validPack && !(order.paymentId && (status === 'suspended' || status === 'refunded' || finalNotice ||
          order.finalRefundPending || lookupUnconfirmed))) {
        if (!order.paymentId) {
          order.checkoutId ||= checkoutId;
          order.status = 'review';
        }
        return;
      }
      if (order.status === 'refunded' && status !== 'refunded') return;
      if (finalNotice && status !== 'refunded') {
        order.checkoutId ||= checkoutId;
        if (!order.paymentId) order.needsFirstCreditProof = true;
        order.paymentId ||= payment.id;
        order.status = 'suspended';
        order.finalRefundPending = true;
        abortPendingFirstCredit(order);
        recordTime(order, event);
        return VERIFY_AGAIN;
      }
      if (order.finalRefundPending && status !== 'refunded') {
        // Repair an interruption between persisting the hold and writing to the wallet.
        grant(order, false);
        return;
      }
      if (!order.firstCreditPending && status === 'suspended' && !payment.deleted && validPack && order.paymentId === payment.id &&
          (order.status === 'paid' || order.status === 'suspended') && RECEIPTS.has(event.type)) {
        const notice = event.payment;
        if (notice?.id !== payment.id || notice.invalidReference || notice.invalidLink || notice.detached === false ||
            !sameCheckout(order, notice.checkoutId || checkoutId, notice.reference)) return;
        // Keep a newer receipt pending while the provider still reports a temporary hold.
        if (event.at && (!order.observedAt || event.at > order.observedAt)) {
          order.status = 'suspended';
          return VERIFY_AGAIN;
        }
        if (order.status === 'suspended') return;
      }
      const chargeStateUnconfirmed = !!order.paymentId && validPack && status === null;
      // An authenticated adverse notice for a verified charge can get ahead of the lookup.
      // Hold the grant until a retry sees the provider's state, unless a later receipt is known.
      if (ADVERSE.has(event.type) && (status === 'paid' || lookupUnconfirmed || chargeStateUnconfirmed)) {
        if (olderNotice(order, event)) return;
        order.checkoutId ||= checkoutId;
        if (!order.paymentId) order.needsFirstCreditProof = true;
        order.paymentId ||= payment.id;
        order.status = 'suspended';
        order.reversalPending = true;
        abortPendingFirstCredit(order);
        recordTime(order, event);
        return VERIFY_AGAIN;
      }
      if (!status) {
        if (RECEIPTS.has(event.type) || ADVERSE.has(event.type) || event.type === 'CHECKOUT_PAID') throw retry();
        return;
      }
      if (status === 'paid') {
        if (blocksRestore(order, event)) return;
        if (needsFirstCreditProof(order)) {
          if (!firstCreditVerified) throw retry();
          // Record the chosen charge before changing the balance. A restart must finish
          // the same decision even if a later checkout list has changed.
          order.checkoutId ||= checkoutId;
          order.paymentId = payment.id;
          delete order.needsFirstCreditProof;
          delete order.firstPaymentCandidates;
          order.firstCreditPending = { at: event.at ?? null, receipt: RECEIPTS.has(event.type) };
          if (order.status !== 'suspended') order.status = 'pending';
          return ACTIVATE;
        }
      }
      if (order.firstCreditPending && status !== 'paid') {
        // Commit the adverse decision before disabling the balance. A restart can
        // finish the debit without resurrecting credits from a lagging lookup.
        order.status = status;
        abortPendingFirstCredit(order);
        if (status === 'suspended') order.reversalPending = true;
        else delete order.reversalPending;
        delete order.finalRefundPending;
        recordTime(order, event);
        return DEACTIVATE;
      }
      // The wallet has its own durable idempotency key. If this file fails to save, a retry
      // reapplies the same desired state instead of incrementing or decrementing a balance.
      const granted = grant(order, status === 'paid');
      order.checkoutId ||= checkoutId;
      if (!order.paymentId) order.needsFirstCreditProof = true;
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
      delete order.firstCreditPending;
      if (status === 'refunded') delete order.firstPaymentCandidates;
      recordTime(order, event);
    }, event);
    if (retryNeeded === ACTIVATE) return observe(orderId, event, payment, checkoutId);
    if (retryNeeded === DEACTIVATE) return finishFirstDebit(orderId, event);
    if (retryNeeded === VERIFY_AGAIN) {
      // Persist the hold before changing the wallet. A crash after either write leaves the
      // event retryable and the hold prevents an earlier receipt from undoing the suspension.
      const pending = orderBy(orderId);
      if (pending?.firstDebitPending) finishFirstDebit(orderId);
      else if (pending) grant(pending, false);
      throw retry();
    }
  }

  async function checkoutEvent(order, event) {
    const checkout = event.checkout;
    if (checkout.status !== CHECKOUT_STATES.get(event.type) || checkout.invalidReference ||
        !sameCheckout(order, checkout.id, checkout.reference) ||
        checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'DETACHED') return;
    if (order.removed) {
      const current = markRemovedCheckout(order.id, checkout, event);
      if (checkout.status === 'PAID' && current?.status === 'awaiting-payment') await recoverRemovedCheckout(order.id, event);
      if (checkout.status === 'ACTIVE' && current?.status === 'closing') continueRemovedCheckout(order.id);
      return;
    }
    if (event.type !== 'CHECKOUT_PAID') {
      updateOrder(order.id, (draft, orders) => {
        if (!sameCheckout(draft, checkout.id, checkout.reference) || orders.some(item => item.id !== order.id && item.checkoutId === checkout.id)) return;
        draft.checkoutId ||= checkout.id;
        // A delayed checkout status cannot override an observed payment or pending confirmation.
        if (!draft.paymentId && ['creating', 'ready'].includes(draft.status)) {
          if (event.type === 'CHECKOUT_CREATED' && checkout.reference === draft.id &&
              draft.status === 'creating' && draft.checkoutUntil > now()) {
            draft.checkoutUrl = asaasSandboxCheckoutUrl(checkout.id);
            draft.status = 'ready';
          }
          if (event.type === 'CHECKOUT_CANCELED') draft.status = 'cancelled';
          if (event.type === 'CHECKOUT_EXPIRED') draft.status = 'expired';
        }
      }, event);
      return;
    }
    updateOrder(order.id, (draft, orders) => {
      if (!sameCheckout(draft, checkout.id, checkout.reference) || orders.some(item => item.id !== order.id && item.checkoutId === checkout.id)) return;
      draft.checkoutId ||= checkout.id;
      if (!draft.paymentId && draft.status !== 'review') {
        draft.status = 'pending';
        recordTime(draft, event);
      }
    });
    const current = orderBy(order.id);
    if (!current || current.checkoutId !== checkout.id) return;
    await verifyCheckoutPayment(current, event);
  }

  async function verifyCheckoutPayment(order, event, preloaded = null) {
    if (order.paymentConflict) return;
    if (order.firstDebitPending) return finishFirstDebit(order.id);
    if (!order.removed && needsFirstCreditProof(order)) {
      if (order.paymentId && order.status === 'suspended') return;
      return verifyFirstCredit(order, event);
    }
    let { paymentId } = order;
    if (!paymentId) {
      // A removed order has no wallet to activate. Keep its closure and review rules.
      const linked = preloaded ?? await asaas.listCheckoutPayments(order.checkoutId);
      const candidates = new Set(linked.filter(item => item.checkoutId === order.checkoutId && paymentState(item)).map(item => item.id));
      if (!candidates.size) throw retry();
      if (candidates.size > 1) {
        updateOrder(order.id, draft => {
          if (draft.paymentId) return;
          draft.status = 'payment-conflict';
          draft.paymentConflict = true;
        }, event);
        return;
      }
      [paymentId] = candidates;
    }
    const payment = await asaas.lookupPayment(paymentId);
    if (!payment) throw retry();
    if (payment.id !== paymentId) return;
    if (payment.checkoutId === order.checkoutId || (!payment.checkoutId && payment.id === order.paymentId)) {
      observe(order.id, event, payment, order.checkoutId);
    } else if (awaitingCheckoutLink(order, payment, order.checkoutId)) throw retry();
  }

  function rememberFirstCandidates(order, ids) {
    const existing = orderBy(order.id);
    if (!existing || existing.removed || existing.paymentConflict || !needsFirstCreditProof(existing)) return;
    if (existing.firstPaymentCandidatesBlocked || ids.every(id => existing.firstPaymentCandidates?.includes(id))) return existing;
    return updateOrder(order.id, draft => {
      const candidates = new Set([...(draft.firstPaymentCandidates ?? []), ...ids]);
      if (candidates.size > MAX_FIRST_PAYMENT_CANDIDATES) {
        draft.firstPaymentCandidatesBlocked = true;
        draft.status = 'review';
      } else if (candidates.size !== (draft.firstPaymentCandidates?.length ?? 0)) {
        draft.firstPaymentCandidates = [...candidates];
      }
      return draft;
    });
  }

  async function verifyFirstCredit(order, event, direct) {
    const witness = rememberFirstCandidates(order, direct ? [direct.id] : []);
    if (!witness) return;
    if (witness.firstPaymentCandidatesBlocked) throw retry();
    const linked = await asaas.listCheckoutPayments(order.checkoutId);
    // The listing can lag both a payment notice and the details of its other payments.
    const current = rememberFirstCandidates(order, linked.filter(item => item.checkoutId === order.checkoutId).map(item => item.id));
    if (!current) {
      const removed = orderBy(order.id);
      if (removed?.removed) return verifyCheckoutPayment(removed, event, linked);
      return;
    }
    if (current.firstPaymentCandidatesBlocked) throw retry();
    const ids = current.firstPaymentCandidates ?? [];
    const confirmed = [];
    const stillPlausible = [];
    let uncertain = !ids.length;
    for (const id of ids) {
      const payment = direct?.id === id ? direct : await asaas.lookupPayment(id);
      if (payment?.id === id && incompatibleFirstPayment(order, payment)) continue;
      stillPlausible.push(id);
      if (payment?.id !== id || payment.invalidLink || payment.invalidReference || payment.checkoutId !== order.checkoutId ||
          !matchesPack(order, payment) || !paymentState(payment)) {
        uncertain = true;
        continue;
      }
      confirmed.push(payment);
    }
    if (confirmed.length > 1 || (!confirmed.length && !uncertain)) {
      updateOrder(order.id, draft => {
        if (draft.removed || !needsFirstCreditProof(draft)) return;
        if (confirmed.length > 1) draft.paymentConflict = true;
        delete draft.firstPaymentCandidates;
        draft.status = 'review';
      }, event);
      return;
    }
    if (uncertain) {
      if (stillPlausible.length < ids.length) updateOrder(order.id, draft => {
        if (!draft.removed) draft.firstPaymentCandidates = stillPlausible;
      });
      throw retry();
    }
    const [payment] = confirmed;
    if ((direct && direct.id !== payment.id) || (order.paymentId && order.paymentId !== payment.id)) throw retry();
    observe(order.id, event, payment, order.checkoutId, { firstCreditVerified: true });
  }

  function markRemovedCheckout(id, checkout, event) {
    return updateOrder(id, (order, orders) => {
      if (!order.removed || !sameCheckout(order, checkout.id, checkout.reference) ||
          orders.some(item => item.id !== id && item.checkoutId === checkout.id)) return null;
      order.checkoutId ||= checkout.id;
      if (checkout.status === 'PAID' && !['payment-review', 'payment-conflict', 'refunded'].includes(order.status)) {
        order.status = 'awaiting-payment';
      } else if (order.status === 'closing' && ['CANCELED', 'EXPIRED'].includes(checkout.status)) {
        order.status = checkout.status === 'CANCELED' ? 'cancelled' : 'expired';
      }
      return order;
    }, checkout.status === 'PAID' ? null : event);
  }

  async function recoverRemovedCheckout(id, event = { type: 'CHECKOUT_PAID' }) {
    if (!asaas) return;
    if (checkoutTasks.has(id)) return checkoutTasks.get(id);
    const order = orderBy(id);
    if (!order?.removed || !order.checkoutId) return;
    const operation = (async () => {
      if (order.status === 'closing') {
        const result = await asaas.cancelCheckout(order.checkoutId);
        if (result?.id !== order.checkoutId || (result.externalReference != null && result.externalReference !== id) ||
            !['CANCELED', 'EXPIRED', 'PAID'].includes(result.status)) throw retry();
        markRemovedCheckout(id, { id: result.id, reference: result.externalReference, status: result.status });
      }
      const current = orderBy(id);
      if (current?.status === 'awaiting-payment') await verifyCheckoutPayment(current, event);
    })();
    checkoutTasks.set(id, operation);
    try { await operation; }
    finally { checkoutTasks.delete(id); }
  }

  const reportPending = () => onError('Could not finish a pending Sandbox Buddy top-up closure');
  const continueRemovedCheckout = id => { void recoverRemovedCheckout(id).catch(reportPending); };

  async function paymentEvent(order, event) {
    const target = event.payment;
    if (!RECEIPTS.has(event.type) && !ADVERSE.has(event.type)) return;
    if (order.paymentId && order.paymentId !== target.id) return;
    if (order.paymentConflict) return;
    let current, lookupError;
    try { current = await asaas.lookupPayment(target.id); }
    catch (error) { lookupError = error; }
    if (!current) {
      if (orderBy(order.id)?.removed) throw lookupError || retry();
      if (ADVERSE.has(event.type) && conflictingPaymentNotice(order, target)) throw lookupError || retry();
      if (FINAL_REFUNDS.has(event.type) && order.paymentId === target.id && order.checkoutId) {
        observe(order.id, event, { id: target.id, reference: order.id }, order.checkoutId);
        return;
      }
      const knownCharge = order.paymentId === target.id && order.checkoutId && !target.invalidReference &&
        sameCheckout(order, target.checkoutId || order.checkoutId, target.reference);
      const verifiedDeletion = !lookupError && event.type === 'PAYMENT_DELETED';
      if (ADVERSE.has(event.type) && knownCharge && !verifiedDeletion) {
        observe(order.id, event, { id: target.id, reference: order.id }, order.checkoutId, { lookupUnconfirmed: true });
        return;
      }
      if (lookupError) throw lookupError;
      // A confirmed 404 after a deletion only affects a charge already verified for this order.
      if (!verifiedDeletion || order.paymentId !== target.id || !order.checkoutId) throw retry();
      observe(order.id, event, { id: target.id, reference: order.id, deleted: true }, order.checkoutId);
      return;
    }
    if (current.id !== target.id) return;
    const checkoutId = current.checkoutId || (order.paymentId === current.id ? order.checkoutId : null);
    if (ADVERSE.has(event.type) && conflictingPaymentNotice(order, target, current.checkoutId || order.checkoutId)) return;
    const canApplyReceipt = !order.removed && !order.finalRefundPending && order.status !== 'refunded' &&
      RECEIPTS.has(event.type) && !blocksRestore(order, event);
    const status = paymentState(current);
    const termsPending = canApplyReceipt && (status === 'paid' || status == null ||
      (status === 'suspended' && order.status === 'suspended')) && incompleteReceiptTerms(order, current, target);
    const paid = status === 'paid' && matchesPack(order, current) && !current.invalidReference && !current.invalidLink;
    if (checkoutId && canApplyReceipt && needsFirstCreditProof(order) && (paid || termsPending)) {
      if (target.invalidReference || target.invalidLink || target.detached === false ||
          !sameCheckout(order, checkoutId, current.reference) ||
          !sameCheckout({ ...order, checkoutId }, target.checkoutId || checkoutId, target.reference)) return;
      const pending = updateOrder(order.id, (draft, orders) => {
        if (draft.removed || orders.some(item => item.id !== draft.id && item.checkoutId === checkoutId)) return;
        draft.checkoutId ||= checkoutId;
        if (!draft.paymentId && !draft.firstPaymentCandidatesBlocked) {
          draft.status = 'pending';
          if (paid) recordTime(draft, event);
        }
        return draft;
      });
      if (pending) await verifyFirstCredit(pending, event, current);
      else if (orderBy(order.id)?.removed) observe(order.id, event, current, checkoutId);
    } else if (termsPending) throw retry();
    else if (checkoutId) observe(order.id, event, current, checkoutId);
    else if (awaitingCheckoutLink(order, current, target.checkoutId)) throw retry();
  }

  async function handleWebhook(event) {
    const order = findOrder(event);
    if (!order) {
      const matchesTopup = !!tagged(event.checkout || event.payment);
      if (matchesTopup && !asaas) throw retry();
      return matchesTopup;
    }
    if (store.read().events.includes(event.id)) return true;
    // An authenticated A2/A6 notice already queued locally still needs provider verification.
    if (!asaas || processing) throw retry();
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
      const user = readSession(req);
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
        if (samePack(pending.pack, pack) && sameTarget(pending, target) && resumable(pending)) return json(res, 200, snapshot(user.id, targets));
        return failure(res, 409, 'billing-checkout-pending');
      }

      const order = { id: PREFIX + randomUUID(), userId: user.id, pack: publicPack(pack), status: 'creating',
        billingTypes: cfg.pixEnabled ? ['CREDIT_CARD', 'PIX'] : CARD_ONLY,
        checkoutUntil: now() + CHECKOUT_MS + 120_000,
        ...(shared ? { target: { source, scopeId: target.scopeId } } : {}) };
      try {
        store.write(state => { state.orders.push(order); });
        const callback = { successUrl: cfg.returnUrl, cancelUrl: cfg.returnUrl, expiredUrl: cfg.returnUrl };
        const created = await asaas.createCheckout({ kind: 'topup', reference: order.id, amountCents: pack.amountCents,
          name: pack.label, callback, minutesToExpire: CHECKOUT_MINUTES, billingTypes: order.billingTypes });
        updateOrder(order.id, (draft, orders) => {
          if (draft.status !== 'creating' && !draft.removed) return;
          if (!sameCheckout(draft, created.id, draft.id) || orders.some(item => item.id !== draft.id && item.checkoutId === created.id)) {
            if (!draft.removed) draft.status = 'review';
            return;
          }
          draft.checkoutId = created.id;
          if (!draft.removed) {
            draft.checkoutUrl = created.url;
            draft.status = 'ready';
          }
        });
      } catch (error) {
        // A timeout might already have created the Checkout; retain the reference until expiry.
        if ([400, 401, 403, 422].includes(error.upstreamStatus)) {
          try { updateOrder(order.id, draft => { if (!draft.removed && !draft.checkoutId) draft.status = 'failed'; }); }
          catch { /* The reserved checkout can still expire normally. */ }
        }
        return failure(res, 503, 'billing-provider-unavailable');
      }
      if (orderBy(order.id)?.removed) {
        continueRemovedCheckout(order.id);
        return failure(res, 404, 'billing-unavailable');
      }
      if (actor(req)?.id !== user.id) return failure(res, 404, 'billing-unavailable');
      try {
        const currentTargets = targetsOf(user.id);
        const currentTarget = findTarget(currentTargets, source, shared ? body.targetKey : undefined);
        return currentTarget && sameTarget(order, currentTarget) ? json(res, 201, snapshot(user.id, currentTargets)) : unavailable();
      } catch { return failure(res, 503, 'billing-provider-unavailable'); }
    },
  };

  function removeUser(uid) {
    if (!uid || !ordersOf(uid).length) return;
    store.write(state => {
      state.orders = state.orders.flatMap(order => {
        if (order.userId !== uid) return [order];
        if (!UNRESOLVED.has(order.status) && order.status !== 'suspended') return [];
        // The provider correlation remains pseudonymous. Neither the account nor its destination survives here.
        const marker = { id: order.id, removed: true, amountCents: order.pack.amountCents,
          ...(acceptsMethod(order, 'PIX') ? { billingTypes: order.billingTypes } : {}),
          status: order.paymentConflict ? 'payment-conflict' : order.targetUnavailable ? 'payment-review' :
            (order.paymentId || order.status === 'pending') ? 'awaiting-payment' : 'closing',
          ...(order.checkoutId ? { checkoutId: order.checkoutId } : {}), ...(order.paymentId ? { paymentId: order.paymentId } : {}),
          ...(order.paymentConflict ? { paymentConflict: true } : {}) };
        return [marker];
      });
    });
    void retryRemovedCheckouts();
  }

  async function sweepRemovedCheckouts() {
    try {
      for (const order of store.read().orders.filter(item => item.removed && item.checkoutId &&
          ['closing', 'awaiting-payment'].includes(item.status))) {
        try { await recoverRemovedCheckout(order.id); }
        catch { reportPending(); }
      }
    } catch { reportPending(); }
  }
  let recoveryRun;
  async function retryRemovedCheckouts() {
    if (!asaas) return;
    return (recoveryRun ||= sweepRemovedCheckouts().finally(() => { recoveryRun = null; }));
  }
  let pendingSweep;
  let pendingOffset = 0;
  async function sweepPendingCheckouts() {
    try {
      const pending = store.read().orders.filter(order => awaitsPayment(order) && (asaas || order.firstDebitPending));
      if (!pending.length) return;
      const start = pendingOffset % pending.length;
      for (let offset = 0; offset < Math.min(pending.length, PAYMENT_RETRY_BATCH); offset++) {
        if (processing) return;
        const index = (start + offset) % pending.length;
        pendingOffset = index + 1;
        const { id } = pending[index];
        const order = orderBy(id);
        if (!awaitsPayment(order) || checkoutTasks.has(id)) continue;

        // Share the webhook and deletion locks while retrying an already witnessed checkout.
        processing = true;
        const proof = order.firstCreditPending;
        const event = proof?.receipt
          ? { type: 'PAYMENT_RECEIVED', at: proof.at, payment: { id: order.paymentId, checkoutId: order.checkoutId } }
          : { type: 'CHECKOUT_PAID', at: proof?.at ?? order.observedAt };
        const operation = verifyCheckoutPayment(order, event);
        checkoutTasks.set(id, operation);
        try { await operation; }
        catch { onError('Could not verify a pending Sandbox Buddy top-up payment'); }
        finally {
          checkoutTasks.delete(id);
          processing = false;
        }
      }
    } catch { onError('Could not read pending Sandbox Buddy top-up payments'); }
  }
  async function retryPendingCheckouts() {
    return (pendingSweep ||= sweepPendingCheckouts().finally(() => { pendingSweep = null; }));
  }
  const sweep = setInterval(() => {
    void retryRemovedCheckouts();
    void retryPendingCheckouts();
  }, 5 * 60_000);
  sweep.unref();
  return { routes, available, sources, groupLocked, hasTargetReview, canViewOrder, knowsWebhookOrder, handleWebhook, removeUser,
    retryRemovedCheckouts, retryPendingCheckouts,
    stop() { clearInterval(sweep); budgets?.stop(); } };
}
