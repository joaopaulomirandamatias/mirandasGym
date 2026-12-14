import { normalizeEmail } from '../../password.js';

const SEND_URL = 'https://api.resend.com/emails';
const MAX_RESPONSE_BYTES = 8 * 1024;
const MESSAGE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[!-~]{1,256}$/;
const RECEIPT_KEY = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function senderMailbox(from) {
  if (typeof from !== 'string' || from.length > 320 || CONTROL.test(from)) return null;
  const mailbox = /^[^<>]+ <([^<>]+)>$/.exec(from)?.[1] ?? from;
  return mailbox.trim() === mailbox ? normalizeEmail(mailbox) : null;
}

export function progressEmailSenderDomain(from) {
  return senderMailbox(from)?.split('@')[1] ?? null;
}

async function responseJson(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function delayHeader(headers, { useRateReset = false } = {}) {
  const after = headers?.get('retry-after')?.trim() ?? '';
  const time = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
  if (Number.isSafeInteger(time) && time >= 0) return { retryAfterMs: time };
  if (!useRateReset) return {};
  const reset = headers?.get('ratelimit-reset')?.trim() ?? '';
  const fallback = /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
  return Number.isSafeInteger(fallback) ? { retryAfterMs: fallback } : {};
}

async function classify(response) {
  const httpStatus = response?.status;
  if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus > 599) {
    return { outcome: 'invalid-response', code: 'invalid-http-response' };
  }
  if (httpStatus < 300) {
    const content = await responseJson(response);
    return typeof content?.id === 'string' && MESSAGE_ID.test(content.id)
      ? { outcome: 'sent', messageId: content.id }
      : { outcome: 'invalid-response', code: 'invalid-confirmation', httpStatus };
  }
  if (httpStatus === 429) {
    const content = await responseJson(response);
    const code = content?.name === 'daily_quota_exceeded' ? 'daily-quota'
      : content?.name === 'monthly_quota_exceeded' ? 'monthly-quota' : 'rate-limit';
    return { outcome: 'rate-limited', code, httpStatus, ...delayHeader(response.headers, { useRateReset: code === 'rate-limit' }) };
  }
  if (httpStatus === 409) {
    const content = await responseJson(response);
    if (content?.name === 'concurrent_idempotent_requests') {
      return { outcome: 'transient', code: 'idempotency-in-progress', httpStatus, ...delayHeader(response.headers) };
    }
    if (content?.name === 'invalid_idempotent_request') {
      return { outcome: 'permanent', code: 'idempotency-conflict', httpStatus };
    }
  } else {
    void response.body?.cancel().catch(() => {});
  }
  if (httpStatus === 408 || httpStatus === 425 || httpStatus >= 500) {
    return { outcome: 'transient', code: 'provider-unavailable', httpStatus, ...delayHeader(response.headers) };
  }
  return { outcome: 'permanent', code: 'provider-refused', httpStatus };
}

// Send one plain-text message. The caller owns recipient verification, consent and retries.
// Resend keeps an idempotency key for 24 hours. Retry the same key with an unchanged message.
export function createProgressEmailTransport({ apiKey, from, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (typeof apiKey !== 'string' || !/^[!-~]{1,512}$/.test(apiKey) || !senderMailbox(from) ||
      typeof fetchImpl !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) {
    throw new TypeError('Invalid Buddy email transport configuration.');
  }

  async function send(options, signal) {
    try {
      return await classify(await fetchImpl(SEND_URL, { ...options, signal }));
    } catch {
      return { outcome: 'transient', code: 'network' };
    }
  }

  return async function deliver({ to, subject, text, idempotencyKey, trackReceipt = false } = {}, { signal } = {}) {
    const cancelled = { outcome: 'permanent', code: 'cancelled' };
    if (signal?.aborted) return cancelled;
    const recipient = normalizeEmail(to);
    if (!recipient || CONTROL.test(to) || typeof subject !== 'string' || subject.length > 256 ||
        !subject.trim() || CONTROL.test(subject) || typeof text !== 'string' || text.length > 8192 || !text.trim() ||
        (trackReceipt && (typeof idempotencyKey !== 'string' || !RECEIPT_KEY.test(idempotencyKey))) ||
        (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)))) {
      return { outcome: 'permanent', code: 'invalid-message' };
    }
    const headers = {
      authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'BudBoost'
    };
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
    const body = { from, to: [recipient], subject, text };
    if (trackReceipt) body.tags = [{ name: 'buddy_progress_job', value: idempotencyKey }];

    const controller = new AbortController();
    let timer;
    let onAbort;
    const interrupted = new Promise(resolve => {
      const finish = result => {
        resolve(result);
        controller.abort();
      };
      onAbort = () => finish(cancelled);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish({ outcome: 'transient', code: 'timeout' }), timeoutMs);
    });
    try {
      return await Promise.race([interrupted, send({
        method: 'POST', headers, redirect: 'manual', body: JSON.stringify(body)
      }, controller.signal)]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}
