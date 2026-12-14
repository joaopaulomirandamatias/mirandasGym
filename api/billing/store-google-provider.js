import { createPrivateKey, sign } from 'node:crypto';
import { PLAY_PACKAGE, PLAY_PRODUCT, PLAY_TOKEN } from './store-google-config.js';

const OAUTH = 'https://oauth2.googleapis.com/token';
const PUBLISHER = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const EXPIRY_MARGIN_MS = 60_000;
const VOIDED_PAGE_SIZE = 100;
const MAX_METADATA_BYTES = 128 * 1024;
const PRODUCT_FIELDS = 'packageName,productId,purchaseOptions(purchaseOptionId,state,buyOption,rentOption,regionalPricingAndAvailabilityConfigs(regionCode,availability,price(currencyCode,units,nanos)))';

export class PlayProviderError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const bearer = token => typeof token === 'string' && token.length > 0 && token.length <= 16384 && /^[-A-Za-z0-9._~+/]+=*$/.test(token);

async function readBoundedJson(response) {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_METADATA_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('invalid Publisher response length');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_METADATA_BYTES) throw new Error('invalid Publisher response length');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Obtain scoped credentials server-side. The account key never leaves the process. */
export function createGooglePublisherTokenProvider({ clientEmail, privateKey, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 }) {
  if (typeof clientEmail !== 'string' || clientEmail.length > 254 || !/^[a-z\d._-]+@[a-z\d-]+\.iam\.gserviceaccount\.com$/i.test(clientEmail)) {
    throw new Error('invalid Google Play service account');
  }
  let key;
  try { key = createPrivateKey(privateKey); }
  catch { throw new Error('invalid Google Play service account key'); }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength || 0) < 2048) throw new Error('invalid Google Play service account key');
  let cached;
  let pending;

  async function refresh() {
    const iat = Math.floor(now() / 1000);
    const jwt = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iss: clientEmail, aud: OAUTH, scope: SCOPE, iat, exp: iat + 3600 })}`;
    const assertion = `${jwt}.${sign('RSA-SHA256', Buffer.from(jwt), key).toString('base64url')}`;
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
    try {
      const response = await fetchImpl(OAUTH, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const reply = await response.json();
      if (!bearer(reply?.access_token) || reply?.token_type !== 'Bearer' || !Number.isSafeInteger(reply.expires_in) ||
          reply.expires_in <= 0 || reply.expires_in > 3600) throw new Error();
      cached = { accessToken: reply.access_token, expiresAt: now() + reply.expires_in * 1000 };
      return cached.accessToken;
    } catch { throw new PlayProviderError('store-provider-auth-unavailable', 503); }
  }

  return async function getAccessToken({ rejected } = {}) {
    if (rejected && cached?.accessToken === rejected) cached = null;
    if (cached?.expiresAt > now() + EXPIRY_MARGIN_MS) return cached.accessToken;
    pending ||= refresh().finally(() => { pending = null; });
    return pending;
  };
}

export function createGooglePlayPublisher({ packageName, getAccessToken, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  if (typeof packageName !== 'string' || packageName.length > 255 || !PLAY_PACKAGE.test(packageName) || typeof getAccessToken !== 'function') {
    throw new Error('invalid Google Play publisher configuration');
  }
  const root = `${PUBLISHER}/applications/${encodeURIComponent(packageName)}`;

  async function request(path, method, { allowGone = false, refreshOnUnauthorized = true, readJson = response => response.json() } = {}) {
    async function send(token) {
      if (!bearer(token)) throw new PlayProviderError('store-provider-auth-unavailable', 503);
      try {
        return await fetchImpl(root + path, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      } catch { throw new PlayProviderError('store-provider-unavailable', 503); }
    }
    const token = await getAccessToken();
    let response = await send(token);
    if (response.status === 401 && refreshOnUnauthorized) {
      await response.body?.cancel().catch(() => {});
      response = await send(await getAccessToken({ rejected: token }));
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      // A 404 does not establish that a receipt is permanently gone. Let the caller retry it.
      if (allowGone && response.status === 410) return null;
      throw new PlayProviderError('store-provider-rejected', response.status);
    }
    if (method === 'POST') return;
    try {
      const data = await readJson(response);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch { throw new PlayProviderError('store-provider-invalid-response', 502); }
  }

  const safeToken = purchaseToken => {
    if (typeof purchaseToken !== 'string' || !PLAY_TOKEN.test(purchaseToken)) throw new Error('invalid Google Play purchase token');
    return encodeURIComponent(purchaseToken);
  };
  async function listVoidedPurchases({ startMs, endMs, pageToken = null }) {
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs ||
        (pageToken != null && (typeof pageToken !== 'string' || !pageToken || pageToken.length > 4096))) {
      throw new Error('invalid Google Play voided purchase window');
    }
    const query = new URLSearchParams({
      type: '0', includeQuantityBasedPartialRefund: 'false', maxResults: String(VOIDED_PAGE_SIZE),
      fields: 'voidedPurchases(purchaseToken,orderId,voidedQuantity),tokenPagination(nextPageToken)',
    });
    if (pageToken == null) {
      query.set('startTime', String(startMs));
      query.set('endTime', String(endMs));
    } else query.set('token', pageToken);
    const data = await request(`/purchases/voidedpurchases?${query}`, 'GET');
    const purchases = data.voidedPurchases ?? [];
    const next = data.tokenPagination?.nextPageToken ?? null;
    if (!Array.isArray(purchases) || purchases.length > VOIDED_PAGE_SIZE ||
        (data.tokenPagination != null && (typeof data.tokenPagination !== 'object' || Array.isArray(data.tokenPagination))) ||
        (next !== null && (typeof next !== 'string' || next.length > 4096))) {
      throw new PlayProviderError('store-provider-invalid-response', 502);
    }
    return { purchases, nextPageToken: next || null };
  }
  return {
    packageName,
    listVoidedPurchases,
    async checkVoidedPurchasesAccess() {
      const query = new URLSearchParams({ type: '0', maxResults: '1', fields: 'pageInfo' });
      await request(`/purchases/voidedpurchases?${query}`, 'GET', { readJson: readBoundedJson, refreshOnUnauthorized: false });
    },
    lookupPurchase: purchaseToken => request(`/purchases/productsv2/tokens/${safeToken(purchaseToken)}`, 'GET', { allowGone: true }),
    lookupOneTimeProduct(productId) {
      if (typeof productId !== 'string' || !PLAY_PRODUCT.test(productId)) throw new Error('invalid Google Play product');
      const query = new URLSearchParams({ fields: PRODUCT_FIELDS });
      return request(`/oneTimeProducts/${encodeURIComponent(productId)}?${query}`, 'GET', { readJson: readBoundedJson });
    },
    consumePurchase(productId, purchaseToken) {
      if (typeof productId !== 'string' || !PLAY_PRODUCT.test(productId)) throw new Error('invalid Google Play product');
      return request(`/purchases/products/${encodeURIComponent(productId)}/tokens/${safeToken(purchaseToken)}:consume`, 'POST');
    }
  };
}
