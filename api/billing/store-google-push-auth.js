import { decodeJwt, pickKey, verifySignature } from '../oidc/jwt.js';
import { PlayProviderError } from './store-google-provider.js';

const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW = 30;
const REFRESH_THROTTLE_MS = 60_000;

export function createGooglePlayPushVerifier({ audience, serviceAccountEmail, serviceAccountSubject,
  fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 5000 }) {
  if (typeof audience !== 'string' || !audience.length || audience.length > 512 ||
      typeof serviceAccountEmail !== 'string' || serviceAccountEmail.length > 254 ||
      !/^[a-z\d._-]+@[a-z\d-]+\.iam\.gserviceaccount\.com$/i.test(serviceAccountEmail) ||
      typeof serviceAccountSubject !== 'string' || !/^\d{10,32}$/.test(serviceAccountSubject)) {
    throw new Error('invalid Google Play push identity configuration');
  }
  let cache;
  let pending;
  let lastFetch = -Infinity;

  async function keys(force = false) {
    if (pending) return pending;
    if (cache?.expiresAt > now() && (!force || now() - lastFetch < REFRESH_THROTTLE_MS)) return cache.set;
    if (now() - lastFetch < REFRESH_THROTTLE_MS) throw new PlayProviderError('store-push-keys-unavailable', 503);
    lastFetch = now();
    pending = (async () => {
      try {
        const response = await fetchImpl(CERTS, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'application/json' } });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error();
        }
        const set = await response.json();
        if (!Array.isArray(set?.keys) || !set.keys.length || set.keys.length > 16) throw new Error();
        const maxAge = Number(/(?:^|[, ])max-age=(\d+)/i.exec(response.headers.get('Cache-Control') || '')?.[1] || 300);
        cache = { set, expiresAt: now() + Math.min(maxAge, 3600) * 1000 };
        return set;
      } catch { throw new PlayProviderError('store-push-keys-unavailable', 503); }
    })().finally(() => { pending = null; });
    return pending;
  }

  return async function verifyPushToken(token) {
    let parsed;
    try { parsed = decodeJwt(token); }
    catch { return false; }
    const { claims, header, parts } = parsed;
    const current = Math.floor(now() / 1000);
    if (header.alg !== 'RS256' || header.crit !== undefined || typeof header.kid !== 'string' || !header.kid.length || header.kid.length > 100 ||
        !ISSUERS.has(claims.iss) || claims.aud !== audience || claims.email !== serviceAccountEmail ||
        claims.email_verified !== true || claims.sub !== serviceAccountSubject ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || claims.iat > current + CLOCK_SKEW ||
        claims.exp <= current || claims.exp <= claims.iat || claims.exp - claims.iat > 3600 + CLOCK_SKEW ||
        (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > current + CLOCK_SKEW))) return false;
    const set = await keys();
    const key = pickKey(set, header) || pickKey(await keys(true), header);
    if (!key) return false;
    try { verifySignature(parts, header, key); }
    catch { return false; }
    return true;
  };
}
