import { randomUUID } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { asaasSandboxCheckoutUrl, createAsaasSandbox } from './asaas.js';
import { appAccessForCycle } from './app-access.js';
import { BUDDY_SUBSCRIPTION_KINDS } from './buddy-subscriptions-config.js';
import { ADVERSE_PAYMENT, CONFIRM_PAYMENT, currentPaidCycle, FINAL_REFUNDS, observePayment, paymentHadPaidCycle, paymentStatus, RESTORES,
  SUBSCRIPTION_PAYMENT_EVENTS } from './buddy-subscriptions-cycle.js';
import { billingDay, billingPaymentCycle, createBillingStore } from './store.js';

const PREFIX = 'buddy_subscription_';
const CHECKOUT_MINUTES = 20;
const CHECKOUT_GRACE_MS = 2 * 60_000;
const MAX_EVENTS = 3000;
const OPEN = new Set(['creating', 'ready', 'review']);
const RETRY = Symbol('verify again');
const tagged = resource => resource?.reference?.startsWith(PREFIX) === true;
const retry = () => new Error('Sandbox Buddy subscription requires verification');
const open = order => OPEN.has(order.checkoutStatus) && !order.cancelledAt;
const canCancelCheckout = order => !!order.checkoutId && !order.subscriptionId && open(order) && order.checkoutStatus !== 'review';
const subscriptionOpen = order => !!order.subscriptionId && !order.cancelledAt;
const paidUntil = order => Math.max(0, ...order.payments.filter(payment => payment.status !== 'pending').map(payment => payment.expiresAt));
const hasPaidPeriod = (order, at) => order.payments.some(payment => payment.status === 'paid' && payment.expiresAt > at);
const reserved = (order, at) => open(order) || subscriptionOpen(order) || hasPaidPeriod(order, at);
const requiresReactivation = (order, payment) => !order.cancelledAt && payment?.status !== 'refunded' && !paymentHadPaidCycle(payment) &&
  (order.providerInactive || (order.plan.kind === 'group' && (order.inactivationPendingAt || payment?.status === 'suspended')));
const checkoutMatches = (order, id, resource) => !!id && !resource.invalidReference &&
  (!order.checkoutId || order.checkoutId === id) && (resource.reference ? resource.reference === order.id : order.checkoutId === id);
const candidateMatches = (order, payment) => !payment.invalidReference && !payment.invalidLink && !payment.installmentLinked &&
  (payment.reference == null || payment.reference === order.id) &&
  (payment.checkoutId == null || !order.checkoutId || payment.checkoutId === order.checkoutId) &&
  (payment.billingType == null || payment.billingType === 'CREDIT_CARD') &&
  (payment.amountCents == null || payment.amountCents === order.plan.amountCents);
const matchesBoundPaymentNotice = (order, paymentId, notice) => notice?.id === paymentId &&
  candidateMatches(order, notice) && (notice.subscriptionId == null || notice.subscriptionId === order.subscriptionId) &&
  (notice.subscriptionId === order.subscriptionId || notice.reference === order.id);
const subscriptionMatches = (order, subscription, id) => subscription.id === id && !subscription.invalidReference &&
  subscription.amountCents === order.plan.amountCents && subscription.cycle === 'MONTHLY' && subscription.billingType === 'CREDIT_CARD' &&
  (subscription.reference == null || subscription.reference === order.id);
const subscriptionTermsMissing = subscription => subscription.amountCents == null || subscription.cycle == null || subscription.billingType == null;
const needsCheckoutPayment = order => !!order.checkoutId && (order.checkoutPaymentPending ||
  (!order.subscriptionId && order.checkoutStatus === 'review' && !!order.reviewPaymentId));
const samePlan = (ordered, offered) => ordered.id === offered.id && ordered.kind === offered.kind &&
  ordered.amountCents === offered.amountCents && ordered.credits === offered.credits;

/** The shared Asaas webhook authenticates and normalizes events before dispatching here. */
export function createBuddySubscriptions({ cfg, recoveryCfg = cfg, file, readSession, readBody, json, groupTarget = () => null,
  ownsGroup = () => false, canCheckout = () => true, now = Date.now, provider, onError = () => {} }) {
  if (!file) return { routes: {}, canManage: () => false, cycle: () => null, appAccess: () => appAccessForCycle(null), groupLocked: () => false,
    knowsWebhookOrder: () => false,
    async handleWebhook() { return false; }, async retryCancellations() {}, removeUser() {}, stop() {} };

  // The journal is also the source of confirmed entitlements during a provider configuration pause.
  const asaas = recoveryCfg && (provider || createAsaasSandbox(recoveryCfg));
  const store = createBillingStore(file);
  const budgets = asaas && cfg && createBudgets({ budgets: { edit: { max: 8, windowMs: 2 * 60 * 60_000 } }, now });
  const cancellations = new Map();
  const checkoutCancellations = new Map();
  let processingEvent = false;
  const available = uid => !!asaas && cfg?.accounts.has(uid) === true;
  function canManage(uid) {
    if (!uid) return false;
    if (available(uid)) return true;
    try { return store.read().orders.some(order => order.userId === uid); }
    catch { return false; }
  }
  const actor = (req, allowed) => {
    const user = readSession(req);
    return user && allowed(user.id) ? user : null;
  };
  const ordersOf = (uid, kind) => store.read().orders.filter(order => order.userId === uid && order.plan.kind === kind);
  const visibleCheckout = order => order.checkoutUrl && !order.checkoutCancelRequested &&
    order.checkoutStatus === 'ready' && order.checkoutUntil > now();
  const fail = (res, status, code) => json(res, status, { code, error: code });

  function cycle(uid, kind, groupId) {
    if (!canManage(uid)) return null;
    const orders = ordersOf(uid, kind).filter(order => kind !== 'group' || order.groupId === groupId);
    const paid = currentPaidCycle(orders, now());
    if (!paid) return null;
    return { billingId: paid.order.id, startsAt: paid.payment.startsAt, expiresAt: paid.payment.expiresAt,
      buddyCredits: paid.order.plan.credits };
  }

  function appAccess(uid) {
    const at = now();
    const paid = uid ? currentPaidCycle(ordersOf(uid, 'individual'), at) : null;
    return appAccessForCycle(paid, at);
  }

  function groupLocked(uid, groupId) {
    return ordersOf(uid, 'group').some(order => order.groupId === groupId && reserved(order, now()));
  }

  function publicPlan(uid, kind, target, offers) {
    const at = now();
    const orders = ordersOf(uid, kind);
    const order = orders.findLast(item => reserved(item, at)) || orders.at(-1);
    const canStartCheckout = offers.length > 0 && !orders.some(item => reserved(item, at));
    if (!order) return { status: 'none', canStartCheckout, canCancel: false, revision: null };
    const paid = currentPaidCycle([order], at);
    const lastExpiry = paidUntil(order);
    const groupMatches = kind !== 'group' || order.groupId === target;
    let status = order.checkoutStatus;
    const reversed = !paid && order.payments.some(payment => payment.status !== 'pending' && payment.status !== 'paid' && payment.expiresAt > at);
    if (order.cancelRequested || order.checkoutCancelRequested || order.providerInactive) status = 'reconciling';
    else if (reversed) status = 'reversed';
    else if (order.cancelledAt) status = lastExpiry && !paid && lastExpiry <= at ? 'expired' : 'cancelled';
    else if (order.reviewPaymentId) status = 'review';
    else if (paid && groupMatches) status = 'active';
    else if (!groupMatches && reserved(order, at)) status = 'review';
    else if (order.subscriptionId) status = lastExpiry > 0 && lastExpiry <= at ? 'expired' : 'reconciling';
    else if (open(order) && order.checkoutUntil <= at) status = 'reconciling';
    else if (order.checkoutStatus === 'failed') status = 'expired';
    else if (order.checkoutStatus === 'cancelled') status = 'checkout-cancelled';
    return { status, canStartCheckout, canCancel: !!asaas && subscriptionOpen(order), revision: order.revision, planId: order.plan.id,
      ...(asaas && canCancelCheckout(order) ? { canCancelCheckout: true } : {}),
      ...(paid || lastExpiry ? { expiresAt: paid?.payment.expiresAt || lastExpiry } : {}),
      ...(status === 'ready' && visibleCheckout(order) && groupMatches && offers.some(offer => samePlan(order.plan, offer))
        ? { checkoutUrl: order.checkoutUrl } : {}) };
  }

  function snapshot(uid) {
    const target = groupTarget(uid);
    const plans = available(uid) ? cfg.catalog.filter(plan => (plan.kind === 'individual' || !!target) && canCheckout(uid, plan)) : [];
    const subscriptions = Object.fromEntries(BUDDY_SUBSCRIPTION_KINDS.map(kind =>
      [kind, publicPlan(uid, kind, target, plans.filter(plan => plan.kind === kind))]));
    return { mode: 'sandbox', providerAvailable: !!asaas, plans, subscriptions };
  }

  function update(id, mutate, event) {
    return store.write(state => {
      const order = state.orders.find(item => item.id === id);
      if (!order) return;
      const result = mutate(order, state.orders);
      if (event?.id && result !== RETRY) state.events = [...state.events, event.id].slice(-MAX_EVENTS);
      return result;
    });
  }

  function recordCancellation(order) {
    order.cancelledAt ||= now();
    order.checkoutStatus = 'cancelled';
    delete order.cancelRequested;
    delete order.providerInactive;
    delete order.inactivationPendingAt;
    order.revision = randomUUID();
  }

  function recordProviderStatus(order, status, at) {
    if (status !== 'ACTIVE' && status !== 'INACTIVE') return;
    const inactive = status === 'INACTIVE';
    if (order.plan.kind === 'group') {
      if (at && order.providerStatusAt && at < order.providerStatusAt) return;
      if (at) order.providerStatusAt = at;
      if (inactive) delete order.inactivationPendingAt;
    }
    if (!!order.providerInactive === inactive) return;
    order.providerInactive = inactive;
    order.revision = randomUUID();
  }

  async function cancelWithProvider(id) {
    if (cancellations.has(id)) return cancellations.get(id);
    const current = store.read().orders.find(order => order.id === id);
    if (!current?.subscriptionId || current.cancelledAt) return;
    const pending = (async () => {
      await asaas.cancelSubscription(current.subscriptionId);
      update(id, order => {
        if (order.subscriptionId === current.subscriptionId && !order.cancelledAt) recordCancellation(order);
      });
    })();
    cancellations.set(id, pending);
    try { await pending; }
    finally { cancellations.delete(id); }
  }

  function recordCheckoutOutcome(order, status) {
    order.checkoutStatus = { CANCELED: 'cancelled', EXPIRED: 'expired', PAID: 'review' }[status];
    if (status === 'PAID') order.checkoutPaymentPending = true;
    delete order.checkoutUrl;
    delete order.checkoutCancelRequested;
    order.revision = randomUUID();
  }

  async function cancelCheckoutWithProvider(id) {
    if (checkoutCancellations.has(id)) return checkoutCancellations.get(id);
    const current = store.read().orders.find(order => order.id === id);
    if (!current?.checkoutCancelRequested || !canCancelCheckout(current)) return;
    const pending = (async () => {
      const result = await asaas.cancelCheckout(current.checkoutId);
      if (result?.id !== current.checkoutId || (result.externalReference != null && result.externalReference !== id) ||
          !['CANCELED', 'EXPIRED', 'PAID'].includes(result.status)) throw retry();
      update(id, draft => {
        if (draft.checkoutId === current.checkoutId && canCancelCheckout(draft)) recordCheckoutOutcome(draft, result.status);
      });
      const latest = store.read().orders.find(order => order.id === id);
      if (latest?.checkoutPaymentPending) {
        try { await reconcileCheckoutPayments(latest); }
        catch { onError('Could not verify the payment of a Sandbox Buddy checkout.'); }
      }
    })();
    checkoutCancellations.set(id, pending);
    try { await pending; }
    finally { checkoutCancellations.delete(id); }
  }

  function findOrder(event) {
    const { checkout, payment, subscription } = event;
    const orders = store.read().orders;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const subscriptionId = subscription?.id || payment?.subscriptionId;
    return orders.find(order => (checkoutId && order.checkoutId === checkoutId) ||
      (subscriptionId && order.subscriptionId === subscriptionId) || (payment && order.payments.some(item => item.id === payment.id))) ||
      orders.find(order => order.id === (checkout || payment || subscription)?.reference);
  }

  function knowsWebhookOrder({ checkout, payment, subscription }) {
    const resource = checkout || payment || subscription;
    if (!resource?.id) return false;
    const checkoutId = checkout?.id || payment?.checkoutId;
    const subscriptionId = subscription?.id || payment?.subscriptionId;
    const matches = store.read().orders.filter(order =>
      (resource.reference != null && order.id === resource.reference) || (checkoutId && order.checkoutId === checkoutId) ||
      (subscriptionId && order.subscriptionId === subscriptionId) ||
      (payment && order.payments?.some(item => item.id === payment.id)));
    if (!matches.length) return false;
    const [order] = matches;
    if (matches.length !== 1 || resource.invalidReference || (resource.reference != null && resource.reference !== order.id) ||
        (checkoutId && order.checkoutId && checkoutId !== order.checkoutId) ||
        (subscriptionId && order.subscriptionId && subscriptionId !== order.subscriptionId) ||
        (checkout?.chargeTypes?.length && (checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'RECURRENT'))) {
      throw new Error('Conflicting Sandbox Buddy subscription order references.');
    }
    return true;
  }

  function recordPaymentReview(order, paymentId) {
    if (!order.subscriptionId) order.checkoutStatus = 'review';
    else delete order.checkoutPaymentPending;
    order.reviewPaymentId = paymentId;
    order.revision = randomUUID();
  }

  async function reconcilePayment(order, event, paymentId, checkoutId, candidate) {
    const known = order.payments.find(row => row.id === paymentId);
    const matchingPendingRefund = event.type === 'PAYMENT_REFUND_IN_PROGRESS' && order.subscriptionId &&
      (known?.status === 'paid' || known?.status === 'suspended') && !known.finalRefundPending && event.at &&
      matchesBoundPaymentNotice(order, paymentId, event.payment);
    const canHoldPendingRefund = matchingPendingRefund && (!known.observedAt || event.at > known.observedAt);
    const recordedIdentity = { id: paymentId, subscriptionId: order.subscriptionId };
    let payment = candidate?.payment;
    let lookupError;
    if (!payment) {
      try { payment = await asaas.lookupPayment(paymentId); }
      catch (error) { lookupError = error; }
    }
    if (payment && payment.id !== paymentId) return;
    if (!payment) {
      if ((known && FINAL_REFUNDS.has(event.type)) || (lookupError && canHoldPendingRefund)) {
        payment = recordedIdentity;
      } else if (known && event.type === 'PAYMENT_DELETED' && !lookupError) {
        payment = { ...recordedIdentity, deleted: true };
      } else throw lookupError || retry();
    }
    if (!order.subscriptionId && payment.installmentLinked) return;
    if (payment.invalidReference || ((payment.invalidLink || event.payment?.invalidLink) && !ADVERSE_PAYMENT.has(event.type)) ||
        (payment.reference && payment.reference !== order.id) ||
        (order.subscriptionId && payment.subscriptionId && order.subscriptionId !== payment.subscriptionId) ||
        (payment.checkoutId && ((checkoutId && payment.checkoutId !== checkoutId) ||
          (order.checkoutId && payment.checkoutId !== order.checkoutId)))) return;
    if (known && RESTORES.has(event.type)) {
      const receipt = event.payment;
      if (receipt?.id !== paymentId || receipt.invalidReference ||
          (receipt.reference && receipt.reference !== order.id) ||
          (receipt.checkoutId && receipt.checkoutId !== (order.checkoutId || payment.checkoutId)) ||
          (receipt.subscriptionId && receipt.subscriptionId !== order.subscriptionId)) return;
    }
    const termsMissing = payment.amountCents == null || payment.billingType == null;
    const dueDateMissing = !payment.originalDueDate && !payment.dueDate;
    const subscriptionMissing = !payment.subscriptionId;
    if (order.subscriptionId && known?.status !== 'refunded' &&
        (subscriptionMissing || termsMissing || (!known && dueDateMissing)) &&
        candidateMatches(order, payment) && matchesBoundPaymentNotice(order, paymentId, event.payment)) {
      if (CONFIRM_PAYMENT.has(event.type)) throw retry();
      if (subscriptionMissing && ((known && FINAL_REFUNDS.has(event.type)) || canHoldPendingRefund)) {
        // Hold the existing cycle while waiting for the refund detail to carry its verified link.
        payment = recordedIdentity;
      } else if (subscriptionMissing && matchingPendingRefund && known.awaitingReversal && event.at === known.observedAt) {
        throw retry();
      }
    }
    const initialTermsMissing = !order.subscriptionId && (termsMissing || dueDateMissing);
    if (initialTermsMissing || !payment.subscriptionId || (!payment.checkoutId && (!order.subscriptionId || checkoutId))) {
      const matchesOrder = payment.reference === order.id || (order.checkoutId && payment.checkoutId === order.checkoutId);
      // A confirmation can arrive before the first payment's linkage or terms are present.
      if (!order.subscriptionId && matchesOrder && candidateMatches(order, payment) &&
          (CONFIRM_PAYMENT.has(event.type) || event.type === 'CHECKOUT_PAID')) throw retry();
      return;
    }
    if (!order.subscriptionId && !checkoutMatches(order, payment.checkoutId, payment)) return;
    const markReview = () => update(order.id, draft => recordPaymentReview(draft, paymentId));
    if (!known || !ADVERSE_PAYMENT.has(event.type)) {
      if (payment.billingType !== 'CREDIT_CARD' || payment.amountCents !== order.plan.amountCents) {
        markReview();
        return;
      }
    }
    const recheckPending = known?.status === 'pending' && (payment.originalDueDate || payment.dueDate);
    let cycle = known && !recheckPending ? { startsAt: known.startsAt, expiresAt: known.expiresAt, anchorDay: known.anchorDay }
      : billingPaymentCycle(order, payment);
    if (!cycle) { markReview(); return; }
    if (!order.subscriptionId && !candidate) {
      const linked = await asaas.listCheckoutPayments(payment.checkoutId);
      const selection = await selectCheckoutCandidate({ ...order, checkoutId: payment.checkoutId }, linked, payment);
      if (selection.ambiguous) throw retry();
      if (selection.candidate?.payment.id !== paymentId) { markReview(); return; }
      candidate = selection.candidate;
    }
    let observedSubscription;
    const waitingForReactivation = requiresReactivation(order, known) && !ADVERSE_PAYMENT.has(event.type) && paymentStatus(payment) === 'paid';
    if (!order.subscriptionId || ((cycle.changedAnchor || cycle.ambiguousAnchor) && !order.cancelledAt) ||
        waitingForReactivation) {
      const subscription = candidate?.subscription ?? await asaas.lookupSubscription(payment.subscriptionId);
      if (!subscription) throw retry();
      if ((!order.subscriptionId || waitingForReactivation) && subscription.id === payment.subscriptionId && !subscription.invalidReference &&
          (subscription.reference == null || subscription.reference === order.id) && subscriptionTermsMissing(subscription)) throw retry();
      if (!subscriptionMatches(order, subscription, payment.subscriptionId)) { markReview(); return; }
      observedSubscription = subscription;
      if (cycle.ambiguousAnchor && subscription.status === 'ACTIVE') {
        cycle = billingPaymentCycle(order, payment, { nextDueDate: subscription.nextDueDate });
      }
    }
    const { changedAnchor, ambiguousAnchor, ...period } = cycle;

    const result = update(order.id, (draft, orders) => {
      if ((draft.subscriptionId && draft.subscriptionId !== payment.subscriptionId) ||
          (draft.checkoutId && payment.checkoutId && draft.checkoutId !== payment.checkoutId)) return;
      const current = draft.payments.find(row => row.id === payment.id);
      if (orders.some(other => other.id !== draft.id && (other.subscriptionId === payment.subscriptionId ||
          (payment.checkoutId && other.checkoutId === payment.checkoutId) || other.payments.some(row => row.id === payment.id)))) {
        if (!draft.subscriptionId) draft.checkoutStatus = 'review';
        return;
      }
      const observation = observePayment(draft, current, payment, event, period);
      if (!observation) return;
      if (observation.payment?.status === 'paid' && current?.status !== 'paid') {
        if (requiresReactivation(draft, current)) {
          if (draft.inactivationPendingAt && observedSubscription?.status === 'INACTIVE' && !observedSubscription.deleted) {
            recordProviderStatus(draft, 'INACTIVE', draft.inactivationPendingAt);
          }
          // An ACTIVE response can still show the state before inactivation.
          if (draft.inactivationPendingAt || observedSubscription?.status !== 'ACTIVE' || observedSubscription.deleted) return RETRY;
        }
        if (draft.payments.some(row => row.id !== paymentId && row.status !== 'pending' &&
            period.startsAt < row.expiresAt && row.startsAt < period.expiresAt)) {
          recordPaymentReview(draft, paymentId);
          return;
        }
      }
      if (observation.payment) {
        if (!draft.subscriptionId) delete draft.reviewPaymentId;
        draft.checkoutId ||= payment.checkoutId;
        draft.subscriptionId ||= payment.subscriptionId;
        draft.checkoutStatus = 'bound';
        delete draft.checkoutCancelRequested;
        delete draft.checkoutPaymentPending;
        delete draft.checkoutPaymentAmbiguous;
        const conflicting = !draft.deleted && orders.some(other => other.id !== draft.id && other.userId === draft.userId &&
          other.plan.kind === draft.plan.kind && (subscriptionOpen(other) || hasPaidPeriod(other, now())));
        if (draft.deleted || conflicting || (draft.plan.kind === 'group' && !ownsGroup(draft.userId, draft.groupId))) {
          draft.cancelRequested = true;
          draft.rejectGrants = true;
        }
        if (!draft.rejectGrants) {
          draft.payments = draft.payments.filter(item => item.id !== payment.id);
          draft.payments.push(observation.payment);
          if (draft.reviewPaymentId === payment.id && observation.payment.status !== 'pending') delete draft.reviewPaymentId;
        }
        if (observedSubscription && !draft.cancelledAt) {
          if (observedSubscription.deleted || observedSubscription.status === 'EXPIRED') recordCancellation(draft);
          else recordProviderStatus(draft, observedSubscription.status, event.at);
        }
        draft.revision = randomUUID();
      }
      return observation.retry ? RETRY : undefined;
    }, event);
    const latest = store.read().orders.find(item => item.id === order.id);
    if (latest?.cancelRequested && latest.rejectGrants) await cancelWithProvider(order.id);
    if (result === RETRY) throw retry();
  }

  async function checkoutCandidate(order, id, verifiedPayment) {
    // Undefined leaves incomplete evidence retryable. Null means the detail contradicts the order.
    const payment = verifiedPayment ?? await asaas.lookupPayment(id);
    if (!payment) return;
    if (payment.id !== id || !candidateMatches(order, payment)) return null;
    if (!payment.checkoutId || !payment.subscriptionId || payment.amountCents == null || payment.billingType == null ||
        (!payment.dueDate && !payment.originalDueDate)) return;
    if (!billingPaymentCycle(order, payment)) return null;
    const subscription = await asaas.lookupSubscription(payment.subscriptionId);
    if (!subscription) return;
    if (subscription.id !== payment.subscriptionId || subscription.invalidReference ||
        (subscription.reference && subscription.reference !== order.id)) return null;
    if (subscriptionTermsMissing(subscription)) return;
    return subscriptionMatches(order, subscription, payment.subscriptionId) ? { payment, subscription } : null;
  }

  async function selectCheckoutCandidate(order, linked, verifiedPayment) {
    const ids = new Set(linked.filter(item => item.checkoutId === order.checkoutId).map(item => item.id));
    // A direct receipt can precede the entry in a successfully queried checkout listing.
    if (verifiedPayment) ids.add(verifiedPayment.id);
    const eligible = [];
    let incomplete = 0;
    for (const id of ids) {
      const candidate = await checkoutCandidate(order, id, verifiedPayment?.id === id ? verifiedPayment : undefined).catch(() => undefined);
      if (candidate === undefined) incomplete++;
      else if (candidate) eligible.push(candidate);
      if (eligible.length === 2) break;
    }
    if (eligible.length + incomplete > 1 && !order.checkoutPaymentAmbiguous) {
      update(order.id, draft => {
        draft.checkoutPaymentAmbiguous = true;
        if (OPEN.has(draft.checkoutStatus)) draft.checkoutStatus = 'review';
        draft.revision = randomUUID();
      });
    }
    if (eligible.length === 2) return { ambiguous: true };
    if (incomplete) throw retry();
    return { candidate: eligible[0] };
  }

  async function reconcileCheckoutPayments(order, event = { type: 'CHECKOUT_PAID' }) {
    const linked = await asaas.listCheckoutPayments(order.checkoutId);
    const bound = store.read().orders.find(item => item.id === order.id);
    if (!bound) return;
    if (bound.subscriptionId) {
      const renewal = linked.filter(item => item.checkoutId === order.checkoutId && item.subscriptionId === bound.subscriptionId &&
        billingPaymentCycle(bound, item)).sort((a, b) => (a.originalDueDate || a.dueDate).localeCompare(b.originalDueDate || b.dueDate))[0];
      if (!renewal) throw retry();
      return reconcilePayment(bound, event, renewal.id, order.checkoutId);
    }
    const { candidate, ambiguous } = await selectCheckoutCandidate(bound, linked);
    if (ambiguous) return;
    if (!candidate) throw retry();
    await reconcilePayment(bound, event, candidate.payment.id, order.checkoutId, candidate);
  }

  async function reconcileCheckout(order, event) {
    const { checkout } = event;
    if (!checkoutMatches(order, checkout.id, checkout) || checkout.chargeTypes.length !== 1 || checkout.chargeTypes[0] !== 'RECURRENT') return;
    if (event.type === 'CHECKOUT_PAID') {
      // The checkout event can precede the first charge. Bind its ID and require the payment API.
      update(order.id, draft => {
        draft.checkoutId ||= checkout.id;
        if (!draft.subscriptionId) {
          if (draft.checkoutStatus === 'review') draft.checkoutPaymentPending = true;
          else recordCheckoutOutcome(draft, 'PAID');
        }
      });
      const bound = store.read().orders.find(item => item.id === order.id);
      if (bound) await reconcileCheckoutPayments(bound, event);
      return;
    }
    const closeRemovedCheckout = update(order.id, draft => {
      draft.checkoutId ||= checkout.id;
      if (!canCancelCheckout(draft)) return;
      if (event.type === 'CHECKOUT_EXPIRED') recordCheckoutOutcome(draft, 'EXPIRED');
      if (event.type === 'CHECKOUT_CANCELED') recordCheckoutOutcome(draft, 'CANCELED');
      if (event.type === 'CHECKOUT_CREATED') {
        if (draft.deleted) {
          draft.checkoutCancelRequested = true;
          return true;
        }
        if (checkout.status === 'ACTIVE' && checkout.reference === draft.id && draft.userId &&
            draft.checkoutStatus === 'creating' && !draft.checkoutCancelRequested && draft.checkoutUntil > now()) {
          draft.checkoutUrl = asaasSandboxCheckoutUrl(checkout.id);
          draft.checkoutStatus = 'ready';
          draft.revision = randomUUID();
        }
      }
    }, event);
    if (closeRemovedCheckout) void retryCancellations();
  }

  async function reconcileSubscription(order, event) {
    const { subscription, type, at } = event;
    if (order.cancelledAt || subscription.invalidReference || (subscription.reference && subscription.reference !== order.id)) return;
    const deletion = type === 'SUBSCRIPTION_DELETED';
    if (!deletion && at && order.providerStatusAt && at < order.providerStatusAt) return;
    const current = await asaas.lookupSubscription(order.subscriptionId);
    if (!current && !deletion) throw retry();
    if (current && (current.id !== order.subscriptionId || current.invalidReference ||
        (current.reference && current.reference !== order.id))) return;
    const linked = subscription.reference === order.id || current?.reference === order.id;
    if (!current || current.deleted || current.status === 'EXPIRED') {
      update(order.id, draft => { if (!draft.cancelledAt) recordCancellation(draft); }, event);
    } else if (deletion) throw retry();
    else if (order.plan.kind === 'group' && type === 'SUBSCRIPTION_INACTIVATED' && current.status !== 'INACTIVE') {
      if (linked && at && (!order.providerStatusAt || at > order.providerStatusAt) &&
          (!order.inactivationPendingAt || at > order.inactivationPendingAt)) {
        update(order.id, draft => { if (!draft.cancelledAt) draft.inactivationPendingAt = at; });
      }
      throw retry();
    } else if (current.status === 'ACTIVE' || current.status === 'INACTIVE') {
      const activation = type === 'SUBSCRIPTION_UPDATED' && subscription.status === 'ACTIVE' && linked &&
        at && at > order.inactivationPendingAt;
      if (current.status === 'ACTIVE' && order.inactivationPendingAt && !activation) throw retry();
      update(order.id, draft => {
        if (draft.cancelledAt) return;
        if (activation) delete draft.inactivationPendingAt;
        recordProviderStatus(draft, current.status, at);
      }, event);
    }
  }

  async function handleWebhook(event) {
    const order = findOrder(event);
    const matchesSubscription = tagged(event.checkout || event.payment || event.subscription);
    // A queued A3 event must stay retryable when only the local journal is available.
    if (!asaas && (order || matchesSubscription)) throw retry();
    if (!order) return matchesSubscription;
    if (store.read().events.includes(event.id)) {
      if (order.cancelRequested && order.rejectGrants) await cancelWithProvider(order.id);
      return true;
    }
    if (processingEvent) throw retry();
    processingEvent = true;
    try {
      if (event.checkout) await reconcileCheckout(order, event);
      else if (event.payment && SUBSCRIPTION_PAYMENT_EVENTS.has(event.type)) await reconcilePayment(order, event, event.payment.id);
      else if (event.subscription?.id && event.subscription.id === order.subscriptionId) {
        await reconcileSubscription(order, event);
      }
      return true;
    } finally { processingEvent = false; }
  }

  const routes = {
    'GET /api/billing/buddy/subscriptions': (req, res) => {
      const user = actor(req, canManage);
      return user ? json(res, 200, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/buddy/subscriptions': async (req, res) => {
      const user = actor(req, available);
      if (!user) return fail(res, 404, 'billing-unavailable');
      const { planId } = await readBody(req, { limit: 8192 }) || {};
      if (actor(req, available)?.id !== user.id) return fail(res, 404, 'billing-unavailable');
      const plan = cfg.catalog.find(item => item.id === planId);
      const target = plan?.kind === 'group' ? groupTarget(user.id) : null;
      if (!plan || (plan.kind === 'group' && !target)) return fail(res, 400, 'billing-plan-invalid');
      if (!canCheckout(user.id, plan)) return fail(res, 404, 'billing-unavailable');
      const orders = ordersOf(user.id, plan.kind);
      const existing = orders.find(item => reserved(item, now()));
      if (existing) {
        if (samePlan(existing.plan, plan) && visibleCheckout(existing) && existing.groupId === target) return json(res, 200, snapshot(user.id));
        return fail(res, 409, subscriptionOpen(existing) || hasPaidPeriod(existing, now())
          ? 'billing-active-subscription' : 'billing-checkout-pending');
      }
      const wait = budgets.take('edit', user.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'rate-limited' }, { 'Retry-After': String(wait) });
      const order = { id: PREFIX + randomUUID(), userId: user.id, groupId: target, plan, day: billingDay(now()), revision: randomUUID(),
        checkoutStatus: 'creating', checkoutUntil: now() + CHECKOUT_MINUTES * 60_000 + CHECKOUT_GRACE_MS, payments: [] };
      store.write(state => { state.orders.push(order); });
      try {
        const callback = { successUrl: cfg.returnUrl, cancelUrl: cfg.returnUrl, expiredUrl: cfg.returnUrl };
        const created = await asaas.createCheckout({ kind: 'subscription', reference: order.id, amountCents: plan.amountCents,
          name: plan.label, callback, minutesToExpire: CHECKOUT_MINUTES, nextDueDate: order.day });
        const closeRemovedCheckout = update(order.id, draft => {
          if ((draft.checkoutId && draft.checkoutId !== created.id) || draft.checkoutStatus !== 'creating') return;
          draft.checkoutId = created.id;
          if (draft.deleted) {
            draft.checkoutCancelRequested = true;
            return true;
          }
          draft.checkoutUrl = created.url;
          draft.checkoutStatus = 'ready';
          draft.revision = randomUUID();
        });
        if (closeRemovedCheckout) {
          void retryCancellations();
          return fail(res, 404, 'billing-unavailable');
        }
      } catch (error) {
        if ([400, 401, 403, 422].includes(error.upstreamStatus)) {
          update(order.id, draft => { if (!draft.checkoutId) draft.checkoutStatus = 'failed'; });
        }
        return fail(res, 503, 'billing-provider-unavailable');
      }
      return actor(req, available)?.id === user.id ? json(res, 201, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    },
    'POST /api/billing/buddy/subscriptions/cancel': async (req, res) => {
      const user = actor(req, canManage);
      if (!user) return fail(res, 404, 'billing-unavailable');
      const { kind, revision, action = 'renewal' } = await readBody(req, { limit: 8192 }) || {};
      if (actor(req, canManage)?.id !== user.id) return fail(res, 404, 'billing-unavailable');
      if (!BUDDY_SUBSCRIPTION_KINDS.includes(kind) || !['checkout', 'renewal'].includes(action) ||
          typeof revision !== 'string' || revision.length > 64) return fail(res, 400, 'billing-cancel-invalid');
      const orders = ordersOf(user.id, kind);
      const order = orders.findLast(item => reserved(item, now())) || orders.at(-1);
      if (action === 'checkout') {
        if (!order || (order.revision !== revision && order.checkoutCancelRevision !== revision)) {
          return fail(res, 409, 'billing-subscription-changed');
        }
        if (!canCancelCheckout(order)) {
          return order.checkoutCancelRevision === revision ? json(res, 200, snapshot(user.id)) : fail(res, 409, 'billing-subscription-changed');
        }
        if (!asaas) return fail(res, 503, 'billing-provider-unavailable');
        if (!order.checkoutCancelRequested) update(order.id, draft => {
          draft.checkoutCancelRequested = true;
          draft.checkoutCancelRevision = revision;
          draft.revision = randomUUID();
        });
        try { await cancelCheckoutWithProvider(order.id); }
        catch { return fail(res, 503, 'billing-provider-unavailable'); }
        return actor(req, canManage)?.id === user.id ? json(res, 200, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
      }
      if (!order || (order.revision !== revision && order.cancelRevision !== revision)) return fail(res, 409, 'billing-subscription-changed');
      if (order.cancelledAt) return json(res, 200, snapshot(user.id));
      if (!order.subscriptionId) return fail(res, 409, 'billing-subscription-changed');
      if (!asaas) return fail(res, 503, 'billing-provider-unavailable');
      if (!order.cancelRequested) update(order.id, draft => {
        draft.cancelRequested = true;
        draft.cancelRevision = revision;
        draft.revision = randomUUID();
      });
      try { await cancelWithProvider(order.id); }
      catch { return fail(res, 503, 'billing-provider-unavailable'); }
      return actor(req, canManage)?.id === user.id ? json(res, 200, snapshot(user.id)) : fail(res, 404, 'billing-unavailable');
    }
  };

  function removeUser(uid) {
    if (!store.read().orders.some(order => order.userId === uid)) return;
    store.write(state => {
      state.orders = state.orders.filter(order => order.userId !== uid || subscriptionOpen(order) || open(order));
      for (const order of state.orders.filter(item => item.userId === uid)) {
        order.userId = null;
        delete order.groupId;
        delete order.checkoutUrl;
        order.payments = [];
        order.deleted = true;
        order.rejectGrants = true;
        order.cancelRequested = true;
        if (canCancelCheckout(order)) order.checkoutCancelRequested = true;
      }
    });
    void retryCancellations();
  }

  let retrying = false;
  async function retryCancellations() {
    if (!asaas || retrying) return;
    retrying = true;
    try {
      const pending = store.read().orders.filter(order => order.cancelRequested && subscriptionOpen(order));
      for (const order of pending) {
        try { await cancelWithProvider(order.id); }
        catch { onError('Could not complete a pending Sandbox Buddy subscription cancellation.'); }
      }
      for (const order of store.read().orders.filter(needsCheckoutPayment)) {
        if (processingEvent) break;
        const current = store.read().orders.find(item => item.id === order.id);
        if (!current || !needsCheckoutPayment(current)) continue;
        processingEvent = true;
        try { await reconcileCheckoutPayments(current); }
        catch { onError('Could not verify the payment of a Sandbox Buddy checkout.'); }
        finally { processingEvent = false; }
      }
      const pendingCheckouts = store.read().orders.filter(order => order.checkoutCancelRequested && canCancelCheckout(order));
      for (const order of pendingCheckouts) {
        try { await cancelCheckoutWithProvider(order.id); }
        catch { onError('Could not complete a pending Sandbox Buddy checkout cancellation.'); }
      }
    } catch { onError('Could not read pending Sandbox Buddy cancellations.'); }
    finally { retrying = false; }
  }
  const sweep = asaas && setInterval(() => { void retryCancellations(); }, 5 * 60_000).unref();

  return { routes, canManage, cycle, appAccess, groupLocked, knowsWebhookOrder, handleWebhook, removeUser, retryCancellations,
    stop() { clearInterval(sweep); budgets?.stop(); } };
}
