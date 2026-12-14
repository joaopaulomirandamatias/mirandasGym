import { createHmac, timingSafeEqual } from 'node:crypto';
import { createWindow } from '../rate-limit.js';
import { PLAY_ORDER, PLAY_PRODUCT, PLAY_TOKEN } from './store-google-config.js';
import { createGooglePurchaseJournal } from './store-google-journal.js';
import { PlayProviderError } from './store-google-provider.js';
import { createGoogleVoidedRecovery } from './store-google-voided.js';

const YET = 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';
const CONSUMED = 'CONSUMPTION_STATE_CONSUMED';
const ONE_TIME_PRODUCT_PURCHASED = 1;
const ONE_TIME_PRODUCT_CANCELED = 2;
const ACK = new Set(['ACKNOWLEDGEMENT_STATE_PENDING', 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED']);
const PUBSUB_RESOURCE = /^projects\/[A-Za-z0-9_-]{1,80}\/subscriptions\/[A-Za-z0-9_.~+%-]{3,255}$/;
const MAX_FUTURE_MS = 5 * 60_000;
const RFC3339 = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const RETRYABLE_LOOKUP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

class StoreError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}

const badPurchase = () => new StoreError('store-purchase-invalid', 400);
const unavailable = () => new StoreError('store-provider-unavailable', 503);
const inProgress = () => new StoreError('store-purchase-in-progress', 409);
const holderMatches = (expected, received) => typeof received === 'string' && received.length === expected.length &&
  /^[A-Za-z0-9_-]+$/.test(received) && timingSafeEqual(Buffer.from(expected), Buffer.from(received));

const settledGrant = (row, uid, productId) => row?.status === 'granted' && row.userId === uid && row.productId === productId &&
  Number.isSafeInteger(row.credits) && row.credits > 0 && row.credits <= 100_000 &&
  !Object.hasOwn(row, 'token') && !row.cancellationPending && !row.revocationPending;

const retryableLookupFailure = error => error instanceof PlayProviderError && (
  (error.code === 'store-provider-unavailable' && error.status === 503) ||
  (error.code === 'store-provider-rejected' && RETRYABLE_LOOKUP_STATUS.has(error.status)));

function purchaseTime(value) {
  const date = typeof value === 'string' && RFC3339.exec(value)?.[1];
  if (!date) return null;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}

function canonicalPurchase(data, packageName, productId, now) {
  if (!data || (data.packageName !== undefined && data.packageName !== packageName) ||
      data.testPurchaseContext?.fopType !== 'TEST' || !Array.isArray(data.productLineItem) ||
      data.productLineItem.length !== 1 || data.productLineItem[0]?.productId !== productId ||
      (data.orderId !== undefined && (typeof data.orderId !== 'string' || !PLAY_ORDER.test(data.orderId)))) throw badPurchase();
  const state = data.purchaseStateContext?.purchaseState;
  if (!['PENDING', 'PURCHASED', 'CANCELLED'].includes(state)) throw badPurchase();
  const offer = data.productLineItem[0].productOfferDetails;
  if (offer?.preorderOfferDetails || offer?.rentOfferDetails || (offer?.quantity !== undefined && offer.quantity !== 1)) throw badPurchase();
  if (state === 'PENDING' || state === 'CANCELLED') return { status: state === 'PENDING' ? 'pending' : 'revoked' };
  const completion = purchaseTime(data.purchaseCompletionTime);
  if (!completion || completion > now() + MAX_FUTURE_MS || offer?.quantity !== 1 || ![0, 1].includes(offer.refundableQuantity) ||
      ![YET, CONSUMED].includes(offer.consumptionState) || !ACK.has(data.acknowledgementState)) throw badPurchase();
  return { status: offer.refundableQuantity === 0 ? 'revoked' : 'paid', consumed: offer.consumptionState === CONSUMED };
}

function decodeNotice(envelope, subscription) {
  const data = envelope?.message?.data;
  const id = envelope?.message?.messageId;
  if (envelope?.subscription !== subscription || typeof id !== 'string' || !/^[\w-]{1,150}$/.test(id) ||
      typeof data !== 'string' || !data.length || data.length > 12_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new StoreError('store-notice-invalid', 400);
  }
  try {
    const notice = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    if (!notice || typeof notice !== 'object' || typeof notice.packageName !== 'string') throw new Error();
    return { id, notice };
  } catch { throw new StoreError('store-notice-invalid', 400); }
}

/** Google Play pilot. Wallet writes and the purchase journal belong to the same API writer. */
export function createGooglePlayBilling({ cfg, recoveryPackageName, file, secret, wallet, readSession, readBody, json, provider,
  verifyPushToken, pushSubscription, accountExists, now = Date.now }) {
  const packageName = cfg?.packageName ?? recoveryPackageName;
  if (!packageName) return { routes: {}, available: () => false, removeUser() {}, async retryUnfinished() {} };
  if (typeof secret !== 'string' || secret.length < 16 || typeof provider?.lookupPurchase !== 'function' ||
      typeof provider?.consumePurchase !== 'function' || provider.packageName !== packageName ||
      typeof verifyPushToken !== 'function' || typeof pushSubscription !== 'string' || !PUBSUB_RESOURCE.test(pushSubscription) ||
      typeof accountExists !== 'function') throw new Error('Google Play pilot requires a verified provider and revocation channel');

  const journal = createGooglePurchaseJournal({ file, secret, packageName });
  const budgets = createWindow({ max: 20, now });
  const locks = new Set();
  const grantReplays = new Set();
  const digest = (kind, value) => createHmac('sha256', secret).update(JSON.stringify(['buddy-google-play', packageName, kind, value])).digest('base64url');
  const accountId = uid => digest('account', uid);
  const tokenHash = token => digest('purchase-token', token);
  const orderHash = order => order && digest('order', order);
  const accounts = cfg?.accounts ?? new Set();
  const canDeliver = uid => !!uid && accounts.has(uid) && accountExists(uid);
  const available = uid => canDeliver(uid) && wallet.eligible(uid);
  const signedIn = req => {
    const uid = readSession(req)?.id;
    return canDeliver(uid) ? uid : null;
  };
  const grantId = row => `gplay_${row.tokenKey}`;
  const apply = (row, active) => wallet.setGrant({ userId: row.userId, orderId: grantId(row), credits: row.credits, active });
  const productOf = id => cfg?.products.find(product => product.productId === id);
  const fail = (res, status, code) => json(res, status, { code, error: code });
  const reply = (res, result) => json(res, result.status === 'pending' ? 202 : 200, result);

  async function locked(tokenKey, action) {
    if (locks.has(tokenKey)) throw inProgress();
    locks.add(tokenKey);
    try { return await action(); }
    finally { locks.delete(tokenKey); }
  }

  function revoke(tokenKey, orderKey, prior, attributed) {
    if (prior?.orderKey && orderKey && prior.orderKey !== orderKey) throw badPurchase();
    if (prior?.status === 'revoked' && !prior.revocationPending) return;
    const row = { tokenKey, orderKey: prior?.orderKey || orderKey, status: 'revoked',
      userId: prior?.userId || attributed?.userId, productId: prior?.productId || attributed?.productId,
      credits: prior?.credits, revocationPending: !!prior?.credits && prior.status !== 'pending' };
    journal.save(row);
    if (row.revocationPending) {
      apply(row, false);
      journal.save({ ...row, revocationPending: false });
    }
  }

  function revokeKnown(purchase) {
    const { purchaseToken, orderId, voidedQuantity } = purchase || {};
    if (typeof purchaseToken !== 'string' || !PLAY_TOKEN.test(purchaseToken) || voidedQuantity != null ||
        (orderId != null && (typeof orderId !== 'string' || !PLAY_ORDER.test(orderId)))) return false;
    const tokenKey = tokenHash(purchaseToken);
    const orderKey = orderHash(orderId);
    if (!journal.byToken(tokenKey)) return false;
    return locked(tokenKey, () => {
      const prior = journal.byToken(tokenKey);
      const orderOwner = journal.byOrder(orderKey);
      if (!prior?.userId || !prior.credits || (prior.orderKey && prior.orderKey !== orderKey) ||
          (orderOwner && orderOwner.tokenKey !== tokenKey)) return false;
      revoke(tokenKey, orderKey, prior);
      return true;
    });
  }

  const voidedRecovery = createGoogleVoidedRecovery({ provider, journal, revokeKnown, now });

  async function process(tokenKey, token, uid, product, { canonical, requireRevocation = false } = {}) {
    let existing = journal.byToken(tokenKey);
    if (existing && (existing.userId !== uid || existing.productId !== product.productId)) throw badPurchase();
    if (existing?.status === 'revoked') {
      if (existing.revocationPending) revoke(tokenKey, existing.orderKey, existing);
      return { status: 'revoked' };
    }
    const data = canonical || await provider.lookupPurchase(token);
    // A cancellation or account deletion can arrive while the Publisher request is in flight.
    existing = journal.byToken(tokenKey);
    if (existing?.status === 'revoked' && !existing.userId) return { status: 'revoked' };
    if (!existing && !canDeliver(uid)) throw new StoreError('store-unavailable', 404);
    if (!data) throw existing ? unavailable() : badPurchase();
    if (!holderMatches(accountId(uid), data.obfuscatedExternalAccountId)) throw badPurchase();
    const purchase = canonicalPurchase(data, packageName, product.productId, now);
    const orderKey = orderHash(data.orderId);
    const owner = journal.byOrder(orderKey);
    if ((owner && owner.tokenKey !== tokenKey) || (existing?.orderKey && orderKey && orderKey !== existing.orderKey)) throw badPurchase();
    const record = status => journal.save({ tokenKey, orderKey, userId: uid, ...product, status, token });
    if (purchase.status === 'revoked') {
      revoke(tokenKey, orderKey, existing, { userId: uid, productId: product.productId });
      return { status: 'revoked' };
    }
    // A verified cancellation can reach Pub/Sub before Publisher updates the purchase.
    // Record that intent so the app, another notice or a restart cannot deliver on stale data.
    if (requireRevocation || existing?.cancellationPending) {
      const row = existing || { tokenKey, status: 'cancelling', userId: uid, productId: product.productId };
      if (!row.cancellationPending || row.token !== token || (!row.orderKey && orderKey)) {
        journal.save({ ...row, orderKey: row.orderKey || orderKey, cancellationPending: true, token });
      }
      if (!requireRevocation && purchase.status === 'pending' && (row.status === 'pending' || !row.credits)) return { status: 'pending' };
      throw unavailable();
    }
    if (purchase.status === 'pending') {
      if (existing && existing.status !== 'pending') throw unavailable();
      // Capture the offer while the verified payment is still pending. The catalog
      // can change before the same account finishes paying.
      if (!existing) record('pending');
      else if (!existing.orderKey && orderKey) journal.save({ ...existing, orderKey });
      return { status: 'pending' };
    }
    if (purchase.consumed && (!existing || existing.status === 'pending')) throw badPurchase();
    if (existing && !existing.orderKey && orderKey) existing = journal.save({ ...existing, orderKey });
    if (existing?.status === 'granted') return { status: 'granted', credits: existing.credits };
    // Recovery can revoke a bound purchase while new deliveries are paused. Leave a
    // prior unfinished grant in the journal without writing credit or consuming the item.
    if (!canDeliver(uid)) return { status: 'pending' };
    if (!existing) existing = record('settling');
    else if (existing.status === 'pending') existing = journal.save({ ...existing, status: 'settling' });
    // Persist the unique claimant first. A crash before or after the wallet write or a lost
    // response after consumption is safe to retry with this same grant ID and original amount.
    apply(existing, true);
    if (!purchase.consumed) await provider.consumePurchase(product.productId, token);
    const final = journal.byToken(tokenKey);
    if (final?.status !== 'settling' || final.userId !== uid || !canDeliver(uid)) throw new StoreError('store-unavailable', 404);
    if (final.cancellationPending) throw unavailable();
    const { token: consumedToken, ...settled } = final;
    journal.save({ ...settled, status: 'granted' });
    return { status: 'granted', credits: settled.credits };
  }

  async function replaySettledGrant(tokenKey, token, uid, productId, callerIsCurrent) {
    if (locks.has(tokenKey) || grantReplays.has(tokenKey)) throw inProgress();
    grantReplays.add(tokenKey);
    try {
      let data, lookupFailure;
      // Waiting for a read about a completed purchase must leave the revocation path free to record an alert.
      try { data = await provider.lookupPurchase(token); }
      catch (error) {
        if (!retryableLookupFailure(error)) throw error;
        lookupFailure = error;
      }
      return await locked(tokenKey, () => {
        if (!callerIsCurrent()) throw new StoreError('store-unavailable', 404);
        const current = journal.byToken(tokenKey);
        if (current?.userId !== uid || current.productId !== productId) throw badPurchase();
        if (current.status === 'revoked') {
          if (current.revocationPending) throw unavailable();
          return { status: 'revoked' };
        }
        if (current.status !== 'granted') throw unavailable();
        if (data) return process(tokenKey, token, uid, { productId, credits: current.credits }, { canonical: data });
        // A durable grant already confirms both the credit and the consumption; a lookup outage cannot grant it again.
        if (lookupFailure && settledGrant(current, uid, productId)) return { status: 'granted', credits: current.credits };
        throw lookupFailure || unavailable();
      });
    } finally { grantReplays.delete(tokenKey); }
  }

  async function handleNotice({ id, notice }) {
    if (notice.packageName !== packageName || journal.noticeSeen(id)) return;
    const { voidedPurchaseNotification: voided, oneTimeProductNotification: item } = notice;
    if (voided && item) throw new StoreError('store-notice-invalid', 400);
    if (voided?.productType === 2) {
      if (typeof voided.purchaseToken !== 'string' || !PLAY_TOKEN.test(voided.purchaseToken) ||
          typeof voided.orderId !== 'string' || !PLAY_ORDER.test(voided.orderId) || ![1, 2].includes(voided.refundType)) {
        throw new StoreError('store-notice-invalid', 400);
      }
      const tokenKey = tokenHash(voided.purchaseToken);
      await locked(tokenKey, () => {
        const orderKey = orderHash(voided.orderId);
        const prior = journal.byToken(tokenKey);
        const owner = journal.byOrder(orderKey);
        if (owner && owner.tokenKey !== tokenKey) return;
        // A voided-purchase notice identifies a specific order. The configured products sell a
        // single quantity, so an associated void removes that grant, even if lookup lags.
        revoke(tokenKey, orderKey, prior);
      });
    } else if (item && [ONE_TIME_PRODUCT_PURCHASED, ONE_TIME_PRODUCT_CANCELED].includes(item.notificationType)) {
      if (typeof item.purchaseToken !== 'string' || !PLAY_TOKEN.test(item.purchaseToken) ||
          typeof item.sku !== 'string' || !PLAY_PRODUCT.test(item.sku)) throw new StoreError('store-notice-invalid', 400);
      const token = item.purchaseToken;
      const tokenKey = tokenHash(token);
      const requireRevocation = item.notificationType === ONE_TIME_PRODUCT_CANCELED;
      if (requireRevocation) {
        // Record the authenticated cancellation while Publisher is in flight for this
        // purchase. Unknown tokens still need a canonical lookup before they can be linked.
        const known = journal.byToken(tokenKey);
        if (known?.userId && known.productId === item.sku && known.status !== 'revoked' &&
            (!known.cancellationPending || known.token !== token)) {
          journal.save({ ...known, cancellationPending: true, token });
        }
      }
      await locked(tokenKey, async () => {
        const existing = journal.byToken(tokenKey);
        if (existing?.status === 'revoked') {
          if (existing.revocationPending) revoke(tokenKey, existing.orderKey, existing);
          return;
        }
        if (existing && existing.productId !== item.sku) return;
        const product = existing ? { productId: existing.productId, credits: existing.credits } : productOf(item.sku);
        if (!product) return;
        const data = await provider.lookupPurchase(token);
        if (!data) throw unavailable();
        if (data.testPurchaseContext?.fopType !== 'TEST') return;
        const current = journal.byToken(tokenKey);
        if (current?.status === 'revoked' && !current.userId) return;
        const uid = current?.userId || [...accounts].find(candidate => holderMatches(accountId(candidate), data.obfuscatedExternalAccountId));
        if (!current?.userId && !canDeliver(uid)) return;
        const result = await process(tokenKey, token, uid, product, { canonical: data, requireRevocation });
        if (result.status === 'pending') throw unavailable();
      });
    }
    journal.remember(id);
  }

  const routes = {
    'GET /api/billing/store/google-play': (req, res) => {
      const uid = signedIn(req);
      if (!available(uid)) return fail(res, 404, 'store-unavailable');
      return json(res, 200, { obfuscatedAccountId: accountId(uid), products: cfg.products, testOnly: true });
    },
    'POST /api/billing/store/google-play/purchases': async (req, res) => {
      const uid = signedIn(req);
      if (!uid) return fail(res, 404, 'store-unavailable');
      const { productId, purchaseToken } = await readBody(req, { limit: 10_000 }) || {};
      if (signedIn(req) !== uid) return fail(res, 404, 'store-unavailable');
      if (typeof productId !== 'string' || !PLAY_PRODUCT.test(productId) || typeof purchaseToken !== 'string' || !PLAY_TOKEN.test(purchaseToken)) {
        return fail(res, 400, 'store-purchase-invalid');
      }
      const wait = budgets.take(uid);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'rate-limited', retryAfter: wait }, { 'Retry-After': String(wait) });
      const tokenKey = tokenHash(purchaseToken);
      try {
        const existing = journal.byToken(tokenKey);
        if (settledGrant(existing, uid, productId)) {
          const result = await replaySettledGrant(tokenKey, purchaseToken, uid, productId, () => signedIn(req) === uid);
          return signedIn(req) === uid ? reply(res, result) : fail(res, 404, 'store-unavailable');
        }
        const result = await locked(tokenKey, () => {
          const product = existing?.userId === uid && existing.productId === productId && existing.credits
            ? { productId, credits: existing.credits } : productOf(productId);
          if (!product) throw badPurchase();
          return process(tokenKey, purchaseToken, uid, product);
        });
        return signedIn(req) === uid ? reply(res, result) : fail(res, 404, 'store-unavailable');
      } catch (error) {
        return error instanceof StoreError ? fail(res, error.status, error.code) : fail(res, 503, 'store-provider-unavailable');
      }
    },
    'POST /api/billing/store/google-play/rtdn': async (req, res) => {
      const token = /^Bearer ([A-Za-z0-9_.-]{1,16384})$/i.exec(typeof req.headers?.authorization === 'string' ? req.headers.authorization : '')?.[1];
      try {
        if (!token || !await verifyPushToken(token)) return fail(res, 401, 'store-push-unauthorized');
      } catch { return fail(res, 503, 'store-provider-unavailable'); }
      const payload = await readBody(req, { limit: 16_384 });
      try {
        await handleNotice(decodeNotice(payload, pushSubscription));
        return json(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof StoreError && error.code === 'store-notice-invalid') return fail(res, 400, error.code);
        return fail(res, 503, 'store-provider-unavailable');
      }
    }
  };

  let retryCursor = 0;
  let retrying;
  async function sweep() {
    const pending = journal.pending();
    const offset = (retryCursor % pending.length) || 0;
    const work = [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, 30);
    retryCursor = offset + work.length;
    let failed = 0;
    for (const item of work) {
      try {
        await locked(item.tokenKey, () => {
          const row = journal.byToken(item.tokenKey);
          if (row?.revocationPending) revoke(row.tokenKey, row.orderKey, row);
          else if (row?.userId && (row.cancellationPending || row.status === 'settling' || row.status === 'pending')) {
            const { token, tokenKey, userId, productId, credits, cancellationPending } = row;
            if (typeof token !== 'string' || !PLAY_TOKEN.test(token) || tokenHash(token) !== tokenKey) return;
            return process(tokenKey, token, userId, { productId, credits }, { requireRevocation: !!cancellationPending });
          }
        });
      } catch { failed++; }
    }
    return { attempted: work.length, failed };
  }

  const retryUnfinished = () => (retrying ||= (async () => {
    const result = await sweep();
    return voidedRecovery ? { ...result, voided: await voidedRecovery.run() } : result;
  })().finally(() => { retrying = null; }));

  return { routes, available, removeUser: journal.removeUser, retryUnfinished };
}
