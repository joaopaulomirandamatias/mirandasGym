import { createWindow } from '../rate-limit.js';
import { createApplePurchaseJournal } from './store-apple-journal.js';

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
  const revokedAt = data.revocationDate;
  if (revokedAt !== undefined && (!timestamp(revokedAt, data.signedDate + MAX_DRIFT) || revokedAt < data.purchaseDate)) throw invalid();
  if (data.revocationType === 'REFUND_PRORATED' ||
      (data.revocationPercentage !== undefined && data.revocationPercentage !== 100_000)) {
    throw new StoreError(503, 'apple-store-review-required');
  }
  if (revokedAt === undefined && (data.revocationReason !== undefined || data.revocationType !== undefined ||
      data.revocationPercentage !== undefined)) throw invalid();
  return { transactionId: data.transactionId, token: asUuid(data.appAccountToken), productId: data.productId, revokedAt };
}

/** `readSession` must accept only an authenticated native bearer session. Wallet writes are synchronous. */
export function createAppleStoreBilling({ cfg, file, secret, verifier, wallet, readSession, accountExists, readBody, json, now = Date.now }) {
  if (!cfg) return { routes: {}, available: () => false, removeUser() {}, retryUnfinished() {} };
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('Apple store requires a server secret');
  const journal = createApplePurchaseJournal({ file, secret, bundleId: cfg.bundleId });
  const budget = createWindow({ max: 20, now });
  let noticeVerifications = 0;
  let retryCursor = 0;

  const canRestore = uid => cfg.accounts.has(uid) && accountExists(uid);
  const available = uid => canRestore(uid) && wallet.eligible(uid);
  const signedIn = req => {
    const uid = readSession(req)?.id;
    return canRestore(uid) ? uid : null;
  };

  const idOf = data => transactionId(data?.transactionId) ? journal.purchaseKey(data.transactionId) : null;
  const productOf = (productId, row) => row?.productId === productId && (row.credits || row.decision?.revoked)
    ? { productId, credits: row.credits }
    : cfg.products.find(product => product.productId === productId);

  function settle(row) {
    if (!row.pending) return true;
    const active = !row.decision?.revoked;
    if (active && !canRestore(row.userId)) return false;
    wallet.setGrant({ userId: row.userId, orderId: `appstore_${row.id}`, credits: row.credits, active });
    journal.save({ ...row, pending: false });
    return true;
  }

  function attributed(id, prior, userId, purchase) {
    if (prior && (prior.erased || prior.userId !== userId || prior.productId !== purchase.productId)) throw invalid();
    return prior || { id, userId, productId: purchase.productId };
  }

  function decide(row, decision) {
    const before = row.decision;
    // Server notifications describe a snapshot at their signing time. A standalone revoked
    // receipt only proves that the refund had occurred on its revocation date.
    if (before && (before.at > decision.at || (before.at === decision.at && (before.revoked || !decision.revoked)))) return row;
    const next = { ...row, decision, pending: !!(row.pending || (row.credits && !!before?.revoked !== decision.revoked)) };
    journal.save(next);
    return next;
  }

  function confirm(uid, data) {
    const id = idOf(data);
    const prior = id && journal.byKey(id);
    const product = productOf(data?.productId, prior);
    if (!product) throw invalid();
    const purchase = canonicalTransaction(data, cfg.bundleId, now());
    if (journal.accountByToken(purchase.token)?.userId !== uid) throw invalid();
    let row = attributed(id, prior, uid, purchase);
    if (purchase.revokedAt) {
      row = decide(row, { at: purchase.revokedAt, revoked: true });
      settle(row);
      // A later reversal can restore a prior grant, but a refund receipt cannot create a new one.
      return { status: row.credits && !row.decision.revoked ? 'granted' : 'revoked' };
    }
    if (row.decision?.revoked) {
      settle(row);
      return { status: 'revoked' };
    }
    if (!row.credits) {
      if (!available(uid)) throw unavailable();
      row = { ...row, credits: product.credits, pending: true };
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
    if (prior?.erased || !productOf(nested.productId, prior)) return;
    const purchase = canonicalTransaction(nested, cfg.bundleId, now());
    const userId = journal.accountByToken(purchase.token)?.userId;
    if (!userId && !prior) return;
    const row = attributed(id, prior, userId, purchase);
    const reversed = notificationType === 'REFUND_REVERSED';
    if (!reversed && (!purchase.revokedAt || purchase.revokedAt > notice.signedDate + MAX_DRIFT)) throw invalid();
    settle(decide(row, { at: notice.signedDate, revoked: !reversed }));
  }

  async function replayNotification(payload) {
    try {
      if (!compactJws(payload)) throw invalid();
      await notify(payload);
    } catch (error) {
      if (error instanceof AppleSignedDataError || (error instanceof StoreError && error.status === 400)) {
        throw Object.assign(new Error('Apple notification is invalid'), { permanent: true });
      }
      if (error instanceof StoreError && error.code === 'apple-store-review-required') {
        throw Object.assign(new Error('Apple notification requires review'), { permanent: true });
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
        if (!available(uid)) throw unavailable();
        const recoveryProductIds = [...journal.recoverableProductIds(uid)]
          .filter(id => !cfg.products.some(product => product.productId === id)).slice(0, 48);
        return json(res, 200, { mode: 'sandbox', appAccountToken: journal.accountToken(uid), products: cfg.products, recoveryProductIds });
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
        return json(res, 200, confirm(uid, data));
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

  return { routes, available, removeUser: journal.removeUser, retryUnfinished, replayNotification };
}
