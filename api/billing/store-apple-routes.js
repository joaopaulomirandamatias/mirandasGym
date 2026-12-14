import { createWindow } from '../rate-limit.js';
import { APPLE_FULL_REFUND, appleRefundPercentage, createApplePurchaseJournal } from './store-apple-journal.js';

const SANDBOX = 'Sandbox';
const MAX_DRIFT = 5 * 60_000;
const MAX_JWS = 62_000;
const DIGITS = /^[1-9][0-9]{0,29}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REFUND_NOTICES = new Set(['REFUND', 'REVOKE', 'REFUND_REVERSED']);

export class AppleSignedDataError extends Error {}

class StoreError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const invalid = () => new StoreError(400, 'apple-purchase-invalid');
const unavailable = () => new StoreError(404, 'apple-store-unavailable');
const temporarilyUnavailable = () => new StoreError(503, 'apple-store-temporarily-unavailable');
const asUuid = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
const transactionId = value => typeof value === 'string' && DIGITS.test(value);
const timestamp = (value, end) => Number.isSafeInteger(value) && value > 0 && value <= end;
const compactJws = value => typeof value === 'string' && value.length <= MAX_JWS && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);

function signedValue(body, key) {
  if (!body || Object.keys(body).length !== 1 || !compactJws(body[key])) throw invalid();
  return body[key];
}

function canonicalTransaction(data, bundleId, time) {
  if (!data || data.bundleId !== bundleId || data.environment !== SANDBOX || data.quantity !== 1 ||
      data.type !== 'Consumable' || data.advancedCommerceInfo !== undefined || !transactionId(data.transactionId) || !asUuid(data.appAccountToken) ||
      (data.originalTransactionId !== undefined && data.originalTransactionId !== data.transactionId) ||
      (data.inAppOwnershipType !== undefined && data.inAppOwnershipType !== 'PURCHASED') ||
      (data.transactionReason !== undefined && data.transactionReason !== 'PURCHASE') ||
      !timestamp(data.signedDate, time + MAX_DRIFT) || !timestamp(data.purchaseDate, data.signedDate + MAX_DRIFT)) throw invalid();
  const { revocationDate, revocationPercentage, revocationType, revocationReason } = data;
  let refund;
  if (revocationDate !== undefined) {
    if (!timestamp(revocationDate, data.signedDate + MAX_DRIFT) || revocationDate < data.purchaseDate ||
        (revocationPercentage !== undefined && (!Number.isSafeInteger(revocationPercentage) || revocationPercentage < 0 ||
          revocationPercentage > APPLE_FULL_REFUND)) ||
        (revocationType === 'REFUND_PRORATED' && revocationPercentage === undefined) ||
        (revocationType === 'REFUND_FULL' && revocationPercentage !== undefined && revocationPercentage !== APPLE_FULL_REFUND)) throw invalid();
    refund = { at: revocationDate, percentage: revocationPercentage ?? APPLE_FULL_REFUND };
  } else if (revocationReason !== undefined || revocationType !== undefined || revocationPercentage !== undefined) {
    throw invalid();
  }
  return { token: asUuid(data.appAccountToken), productId: data.productId, refund };
}

/** `readSession` must accept only an authenticated native bearer session. Wallet writes are synchronous. */
export function createAppleStoreBilling({ cfg, file, secret, verifier, wallet, readSession, accountExists, readBody, json,
  lookupTransaction, now = Date.now }) {
  if (!cfg) return { routes: {}, available: () => false, canRecover: () => false, removeUser() {}, retryUnfinished() {} };
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('Apple store requires a server secret');
  const journal = createApplePurchaseJournal({ file, secret, bundleId: cfg.bundleId });
  const budget = createWindow({ max: 20, now });
  let noticeVerifications = 0;
  let retryCursor = 0;

  const canRestore = uid => cfg.accounts.has(uid) && accountExists(uid);
  const canGrant = uid => canRestore(uid) && wallet.eligible(uid);
  const available = uid => cfg.products.length > 0 && canGrant(uid);
  function canRecover(uid) {
    if (!uid || !accountExists(uid)) return false;
    try { return !!journal.accountByUser(uid) && journal.recoverableProductIds(uid).size > 0; }
    catch { return false; }
  }
  const signedIn = req => {
    const uid = readSession(req)?.id;
    return available(uid) || canRecover(uid) ? uid : null;
  };

  const idOf = data => transactionId(data?.transactionId) ? journal.purchaseKey(data.transactionId) : null;
  const fullyRefunded = row => appleRefundPercentage(row.decision) === APPLE_FULL_REFUND;
  function productOf(productId, row) {
    if (typeof productId !== 'string') return undefined;
    const credits = row?.credits || row?.quotedCredits;
    if (row?.productId === productId && credits) return { productId, credits };
    return cfg.products.find(product => product.productId === productId) ||
      (row?.productId === productId && fullyRefunded(row) ? { productId } : undefined);
  }

  function settle(row) {
    if (!row.pending) return true;
    const active = !fullyRefunded(row);
    const refundedCredits = active ? Math.floor(row.credits * appleRefundPercentage(row.decision) / APPLE_FULL_REFUND) : 0;
    const grant = { userId: row.userId, orderId: `appstore_${row.id}`, credits: row.credits, active, refundedCredits };
    const userActive = accountExists(row.userId);
    // Refunds only revoke existing lots. An inactive placeholder would look like a delivered grant to a later reversal.
    const knownOnly = !active || !userActive || !cfg.accounts.has(row.userId);
    const applied = wallet.setGrant({ ...grant, knownOnly, reduceOnly: active && !userActive });
    if (active && knownOnly && !applied) return false;
    journal.save({ ...row, pending: false });
    return true;
  }

  function attributed(id, prior, userId, purchase) {
    if (prior && (prior.erased || prior.userId !== userId || prior.productId !== purchase.productId)) throw invalid();
    return prior || { id, userId, productId: purchase.productId };
  }

  function decide(row, decision) {
    const before = row.decision;
    const previousPercentage = appleRefundPercentage(before);
    // Server notifications describe a snapshot at their signing time. A standalone revoked
    // receipt only proves that the refund had occurred on its revocation date.
    if (before && (before.at > decision.at || (before.at === decision.at && previousPercentage >= decision.percentage))) return row;
    const next = { ...row, decision, pending: !!(row.pending || (row.credits && previousPercentage !== decision.percentage)) };
    journal.save(next);
    return next;
  }

  async function lookupRefund(transactionId, purchase) {
    try {
      const result = await lookupTransaction(transactionId);
      if (!compactJws(result?.signedTransactionInfo)) throw invalid();
      const signed = await verifier.verifyAndDecodeTransaction(result.signedTransactionInfo);
      const current = canonicalTransaction(signed, cfg.bundleId, now());
      if (signed.transactionId !== transactionId || current.productId !== purchase.productId || current.token !== purchase.token) throw invalid();
      return current.refund;
    } catch {
      throw temporarilyUnavailable();
    }
  }

  async function confirm(uid, data, req) {
    const id = idOf(data);
    const prior = id && journal.byKey(id);
    if (!prior && !available(uid)) throw unavailable();
    const product = productOf(data?.productId, prior);
    if (!product) throw invalid();
    const purchase = canonicalTransaction(data, cfg.bundleId, now());
    if (journal.accountByToken(purchase.token)?.userId !== uid) throw invalid();
    let row = attributed(id, prior, uid, purchase);
    if (purchase.refund) row = decide(row, purchase.refund);
    // A stale receipt for a full refund cannot open a first grant, even after a reversal.
    if (fullyRefunded(row) || (!row.credits && purchase.refund?.percentage === APPLE_FULL_REFUND)) {
      settle(row);
      return { status: 'revoked' };
    }
    if (!row.credits && !product.credits) throw invalid();
    if (!row.credits && (lookupTransaction || row.quotedCredits)) {
      if (!canGrant(uid)) throw unavailable();
      if (!lookupTransaction) throw temporarilyUnavailable();
      if (!row.quotedCredits) {
        // Record the verified owner and original offer before awaiting Apple. The wallet
        // reconciler sees this purchase only after Apple's lookup has allowed a grant.
        row = { ...row, quotedCredits: product.credits };
        journal.save(row);
      }
      let refund, lookupError;
      try { refund = await lookupRefund(data.transactionId, purchase); }
      catch (error) { lookupError = error; }
      if (signedIn(req) !== uid || journal.accountByToken(purchase.token)?.userId !== uid) throw unavailable();
      row = attributed(id, journal.byKey(id), uid, purchase);
      if (refund) row = decide(row, refund);
      if (fullyRefunded(row)) {
        settle(row);
        return { status: 'revoked' };
      }
      if (lookupError && !row.credits) throw lookupError;
    }
    if (!row.credits) {
      if (!canGrant(uid)) throw unavailable();
      const { quotedCredits, ...confirmed } = row;
      const credits = quotedCredits ?? product.credits;
      row = { ...confirmed, credits, pending: true };
      journal.save(row);
    }
    if (!settle(row)) throw unavailable();
    return { status: 'granted' };
  }

  async function notify(payload) {
    const notice = await verifier.verifyAndDecodeNotification(payload);
    if (notice?.version !== '2.0' || !asUuid(notice.notificationUUID) ||
        !timestamp(notice.signedDate, now() + MAX_DRIFT) || typeof notice.notificationType !== 'string') throw invalid();
    const { data, notificationType } = notice;
    if (data && (data.bundleId !== cfg.bundleId || data.environment !== SANDBOX)) throw invalid();
    const relevant = REFUND_NOTICES.has(notificationType);
    if (!data?.signedTransactionInfo && !relevant) return;
    if (!compactJws(data?.signedTransactionInfo)) throw invalid();
    const nested = await verifier.verifyAndDecodeTransaction(data.signedTransactionInfo);
    if (nested?.bundleId !== cfg.bundleId || nested.environment !== SANDBOX) throw invalid();
    if (!relevant) return;
    const id = idOf(nested);
    const prior = id && journal.byKey(id);
    if (prior?.erased || typeof nested.productId !== 'string') return;
    const account = journal.accountByToken(asUuid(nested.appAccountToken));
    // The account may have opened this offer before sales paused without confirming a purchase.
    if (prior?.productId !== nested.productId && !productOf(nested.productId, prior) && !journal.wasOffered(account, nested.productId)) return;
    const purchase = canonicalTransaction(nested, cfg.bundleId, now());
    const userId = account?.userId;
    if (!userId && !prior) return;
    const row = attributed(id, prior, userId, purchase);
    const reversed = notificationType === 'REFUND_REVERSED';
    if (reversed ? nested.revocationPercentage !== undefined : (!purchase.refund || purchase.refund.at > notice.signedDate + MAX_DRIFT)) throw invalid();
    settle(decide(row, { at: notice.signedDate, percentage: reversed ? 0 : purchase.refund.percentage }));
  }

  async function replayNotification(payload) {
    try {
      if (!compactJws(payload)) throw invalid();
      await notify(payload);
    } catch (error) {
      if (error instanceof AppleSignedDataError || (error instanceof StoreError && error.status === 400)) {
        throw Object.assign(new Error('Apple notification is invalid'), { permanent: true });
      }
      throw error;
    }
  }

  function respondError(res, error) {
    if (error instanceof StoreError) return json(res, error.status, { code: error.code });
    if (error instanceof AppleSignedDataError) return json(res, 400, { code: 'apple-purchase-invalid' });
    return json(res, 503, { code: 'apple-store-temporarily-unavailable' });
  }

  const routes = {
    'GET /api/billing/store/apple/products': (req, res) => {
      try {
        const uid = signedIn(req);
        if (!uid) throw unavailable();
        const offers = available(uid) ? cfg.products : [];
        const recoveryProductIds = [...journal.recoverableProductIds(uid)]
          .filter(id => !offers.some(product => product.productId === id)).slice(0, 48);
        const appAccountToken = offers.length ? journal.accountToken(uid, offers.map(({ productId }) => productId)) : journal.accountByUser(uid).token;
        return json(res, 200, { mode: 'sandbox', appAccountToken, products: offers, recoveryProductIds });
      } catch (error) { return respondError(res, error); }
    },
    'POST /api/billing/store/apple/purchase': async (req, res) => {
      const uid = signedIn(req);
      if (!uid) return respondError(res, unavailable());
      const retryAfter = budget.take(uid);
      if (retryAfter) {
        res.setHeader('Retry-After', retryAfter);
        return json(res, 429, { code: 'apple-store-rate-limited' });
      }
      const body = await readBody(req, { limit: MAX_JWS + 256 });
      try {
        const data = await verifier.verifyAndDecodeTransaction(signedValue(body, 'signedTransactionInfo'));
        if (signedIn(req) !== uid) throw unavailable();
        return json(res, 200, await confirm(uid, data, req));
      } catch (error) { return respondError(res, error); }
    },
    'POST /api/billing/store/apple/notifications': async (req, res) => {
      const body = await readBody(req, { limit: MAX_JWS + 256 });
      if (noticeVerifications >= 12) return json(res, 503, { code: 'apple-store-temporarily-unavailable' });
      noticeVerifications++;
      try {
        await notify(signedValue(body, 'signedPayload'));
        return json(res, 200, { ok: true });
      } catch (error) { return respondError(res, error); }
      finally { noticeVerifications--; }
    }
  };

  function retryUnfinished() {
    const pending = journal.pending();
    const offset = (retryCursor % pending.length) || 0;
    const work = [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, 30);
    retryCursor = offset + work.length;
    let failed = 0;
    for (const id of work) {
      try { if (!settle(journal.byKey(id))) failed++; }
      catch { failed++; }
    }
    return { attempted: work.length, failed };
  }

  return { routes, available, canRecover, removeUser: journal.removeUser, retryUnfinished, replayNotification };
}
