import { createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APIError, AppStoreServerAPIClient, Environment, NotificationTypeV2 } from '@apple/app-store-server-library';
import { atomicWrite, syncDir } from '../durable.js';
import { deriveKey, open, seal } from '../integrations/crypto.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RETENTION = 30 * DAY;
const SETTLE_DELAY = 2 * MINUTE;
const OVERLAP = 60 * MINUTE;
const BASE_RETRY_DELAY = 5 * MINUTE;
const MAX_PAGES = 6;
const MAX_RECORDS = 20;
const MAX_JWS = 62_000;
const MAX_TOKEN = 4096;
const SANDBOX_ORIGIN = 'https://api.storekit-sandbox.apple.com';
const BUNDLE = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){1,15}$/;
const ISSUER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEY_ID = /^[A-Za-z0-9]{10}$/;

class SandboxHistoryClient extends AppStoreServerAPIClient {
  // The official SDK handles the JWT and response model. Bound the transport lifetime so an
  // unreachable upstream cannot hold every subsequent recovery cycle open.
  async makeFetchRequest(pathname, query, method, body, headers) {
    const url = new URL(pathname, SANDBOX_ORIGIN);
    url.search = query.toString();
    return fetch(url, { method, body, headers, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  }
}

export function createAppleHistoryClient(env, bundleId) {
  const issuer = env.APPLE_STORE_ISSUER_ID?.trim();
  const keyId = env.APPLE_STORE_KEY_ID?.trim();
  const key = env.APPLE_STORE_PRIVATE_KEY?.trim().replace(/\\n/g, '\n');
  if (!issuer && !keyId && !key) return null;
  const invalid = () => new Error('Apple history credentials are invalid');
  if (!ISSUER.test(issuer || '') || !KEY_ID.test(keyId || '') || !key?.startsWith('-----BEGIN PRIVATE KEY-----') || key.length > 4096) {
    throw invalid();
  }
  try {
    const parsed = createPrivateKey(key);
    if (parsed.asymmetricKeyType !== 'ec' || !['prime256v1', 'secp256r1', 'P-256'].includes(parsed.asymmetricKeyDetails?.namedCurve)) throw invalid();
    return new SandboxHistoryClient(key, keyId, issuer, bundleId, Environment.SANDBOX);
  } catch { throw invalid(); }
}

function createCursor({ file, secret, bundleId }) {
  const key = deriveKey(`budboost-apple-history:${secret}`);
  const aad = `budboost-apple-history:v1:${bundleId}`;
  function read(floor) {
    try {
      const state = JSON.parse(open(key, fs.readFileSync(file, 'utf8'), aad));
      if (state?.v !== 1 || !Array.isArray(state.retries) || !Number.isSafeInteger(state.cursor)) throw new Error();
      return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Apple history cursor unavailable');
      return { v: 1, firstRequested: floor, cursor: floor, scannedThrough: null, scan: null, retries: [], invalid: 0 };
    }
  }
  function write(state) {
    const folder = path.dirname(file);
    if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) syncDir(path.dirname(folder));
    atomicWrite(file, seal(key, JSON.stringify(state), aad), 0o600);
  }
  return { read, write };
}

const newWindow = (start, end) => ({ start, end, token: null, transient: false });

function addGap(state, from, to) {
  if (to <= from) return;
  // These bounds summarize all expired segments, including old retry windows.
  state.retentionGap = {
    earliest: Math.min(from, state.retentionGap?.earliest ?? from),
    latest: Math.max(to, state.retentionGap?.latest ?? to)
  };
}

function trimWindow(state, window, floor) {
  if (window.start >= floor) return true;
  if (window.attempts || window.transient) addGap(state, window.start, Math.min(floor, window.end));
  if (window.end <= floor) return false;
  // Apple ties pagination tokens to the request, including both original dates.
  window.start = floor;
  window.token = null;
  window.transient = false;
  return true;
}

function trimRetention(state, floor) {
  addGap(state, state.cursor, floor);
  state.cursor = Math.max(state.cursor, floor);
  if (state.scan && !trimWindow(state, state.scan, floor)) state.scan = null;
  state.retries = state.retries.filter(window => trimWindow(state, window, floor));
}

function scheduleRetry(state, window, time) {
  const pending = state.retries.find(item => item.start === window.start && item.end === window.end);
  if (pending) return;
  state.retries.push({ ...newWindow(window.start, window.end), attempts: 1, nextAt: time + BASE_RETRY_DELAY });
}

function finishWindow(state, window, time, retry) {
  if (!retry) {
    state.cursor = window.end;
    state.scannedThrough = window.end;
    state.scan = null;
    if (window.transient) scheduleRetry(state, window, time);
    return;
  }
  if (!window.transient) {
    state.retries.splice(state.retries.indexOf(window), 1);
    return;
  }
  window.attempts = Math.min(7, window.attempts + 1);
  window.nextAt = time + BASE_RETRY_DELAY * 2 ** (window.attempts - 1);
  window.token = null;
  window.transient = false;
}

function parsePage(page, previousToken) {
  if (!Array.isArray(page?.notificationHistory) || page.notificationHistory.length > MAX_RECORDS ||
      typeof page.hasMore !== 'boolean') throw new Error('Apple history page unavailable');
  if (!page.hasMore) return { entries: page.notificationHistory, next: null };
  const next = page.paginationToken;
  if (typeof next !== 'string' || !next.length || next.length > MAX_TOKEN || next === previousToken) {
    throw new Error('Apple history pagination unavailable');
  }
  return { entries: page.notificationHistory, next };
}

/** Verify access to one recent page without replaying notices or touching the cursor. */
export async function checkAppleHistoryAccess(client, now) {
  const endDate = now() - SETTLE_DELAY;
  const page = await client.getNotificationHistory(null, { startDate: endDate - DAY, endDate, notificationType: NotificationTypeV2.TEST });
  try { parsePage(page, null); }
  catch { return 'resposta-invalida'; }
  return 'confirmado';
}

/** `replayNotification` uses the V2 HTTP handler's verification and settlement. An explicit
 * `permanent: true` means the signed payload was rejected definitively. Other errors are retried. */
export function createAppleHistoryRecovery({ env = {}, dataDir, bundleId, secret, replayNotification, now = Date.now,
  client = createAppleHistoryClient(env, bundleId), maxPages = MAX_PAGES }) {
  if (!client) return { enabled: false, async run() { return { enabled: false }; } };
  if (typeof bundleId !== 'string' || bundleId.length > 255 || !BUNDLE.test(bundleId) || typeof secret !== 'string' || secret.length < 16 ||
      typeof replayNotification !== 'function' || typeof client.getNotificationHistory !== 'function' ||
      !Number.isInteger(maxPages) || maxPages < 2 || maxPages > MAX_PAGES) throw new Error('Apple history configuration is invalid');

  const cursor = createCursor({ file: path.join(dataDir, 'billing', 'apple-history', `${bundleId}.enc`), secret, bundleId });
  let running;

  async function runOnce() {
    const time = now();
    const target = time - SETTLE_DELAY;
    let floor = time - RETENTION + MINUTE;
    const state = cursor.read(floor);
    floor = Math.max(floor, state.providerFloor ?? floor);
    trimRetention(state, floor);
    cursor.write(state);
    const counts = { pages: 0, replayed: 0, invalid: 0, deferred: 0 };
    let providerUnavailable = false;
    let preferRetry = false;

    for (let request = 0; request < maxPages; request++) {
      if (!state.scan && state.cursor < target) {
        state.scan = newWindow(Math.max(floor, state.cursor - OVERLAP), Math.min(target, state.cursor + DAY));
      }
      const waiting = state.retries.find(window => window.nextAt <= time);
      const retry = !!waiting && (preferRetry || !state.scan);
      const window = retry ? waiting : state.scan;
      if (!window) break;
      preferRetry = !retry;

      let page;
      try {
        page = parsePage(await client.getNotificationHistory(window.token, { startDate: window.start, endDate: window.end }), window.token);
      } catch (error) {
        if (window.token && [APIError.INVALID_PAGINATION_TOKEN, APIError.PAGINATION_TOKEN_EXPIRED].includes(error?.apiError)) {
          window.token = null;
          cursor.write(state);
          continue;
        }
        const retryFloor = now() - RETENTION + 5 * MINUTE;
        if (error?.apiError === APIError.START_DATE_TOO_FAR_IN_PAST && window.start < retryFloor) {
          floor = retryFloor;
          state.providerFloor = floor;
          trimRetention(state, floor);
          cursor.write(state);
          continue;
        }
        providerUnavailable = true;
        break;
      }

      counts.pages++;
      for (const entry of page.entries) {
        const payload = entry?.signedPayload;
        if (typeof payload !== 'string' || !payload.length || payload.length > MAX_JWS) {
          counts.invalid++;
          state.invalid++;
          continue;
        }
        try {
          await replayNotification(payload);
          counts.replayed++;
        } catch (error) {
          if (error?.permanent === true) {
            counts.invalid++;
            state.invalid++;
          } else {
            counts.deferred++;
            window.transient = true;
          }
        }
      }

      if (page.next) window.token = page.next;
      else finishWindow(state, window, time, retry);
      cursor.write(state);
    }

    const backlog = state.cursor < target || !!state.scan;
    return {
      enabled: true, ...counts, firstRequested: state.firstRequested, scannedThrough: state.scannedThrough,
      retries: state.retries.length, invalidObservations: state.invalid, retentionGap: state.retentionGap ?? null,
      backlog, providerUnavailable,
      incomplete: backlog || providerUnavailable || !!(state.retries.length || state.invalid || state.retentionGap)
    };
  }

  function run() {
    return running ||= runOnce().finally(() => { running = null; });
  }

  const lookupTransaction = typeof client.getTransactionInfo === 'function' ? client.getTransactionInfo.bind(client) : undefined;
  return { enabled: true, run, lookupTransaction };
}
