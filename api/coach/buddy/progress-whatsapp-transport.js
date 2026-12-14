const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const API_KEY = /^[!-~]{1,512}$/;
const TEMPLATE = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const RECIPIENT = /^\+[1-9]\d{6,14}$/;
const MESSAGE_ID = /^wamid\.[A-Za-z0-9+/_-]{1,500}={0,2}$/;
const MAX_RESPONSE_BYTES = 8 * 1024;

const rejected = code => ({ outcome: 'rejected', code });
const ambiguous = code => ({ outcome: 'ambiguous', code });
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
export const validWhatsAppRecipient = value => matches(RECIPIENT, value);
export const validWhatsAppMessageId = value => matches(MESSAGE_ID, value);

export async function readWhatsAppProviderJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let bytes = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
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

function providerFailure(status) {
  if (status === 408 || status === 409 || status === 425 || status >= 500) return ambiguous('provider-unavailable');
  return rejected(status === 429 ? 'rate-limited' : 'provider-refused');
}

async function classify(response) {
  const status = response?.status;
  if (!Number.isInteger(status) || status < 200 || status > 599) return ambiguous('invalid-response');
  if (response.redirected || status >= 300) {
    void response.body?.cancel().catch(() => {});
    return response.redirected || status < 400 ? ambiguous('redirect') : providerFailure(status);
  }

  const body = await readWhatsAppProviderJson(response);
  // Evolution can return the Meta error body from sendTemplate with an HTTP success status.
  if (Number.isInteger(body?.status) && body.status >= 400 && body.status <= 599) return providerFailure(body.status);
  if (body?.error || body?.error_data || typeof body?.message === 'string' ||
      body?.status === 'ERROR' || body?.status === 'FAILED') return rejected('provider-refused');
  const messageId = body?.key?.id;
  return validWhatsAppMessageId(messageId) ? { outcome: 'accepted', messageId } : ambiguous('invalid-confirmation');
}

export const whatsappTransportOptions = env => ({
  origin: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN,
  instance: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE,
  apiKey: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY,
  templateName: env.BUDDY_PROGRESS_WHATSAPP_TEMPLATE,
  language: env.BUDDY_PROGRESS_WHATSAPP_LANGUAGE || 'pt_BR',
});

export function whatsappEvolutionConfig({ origin, instance, apiKey, templateName, language = 'pt_BR' } = {}) {
  const base = typeof origin === 'string' && origin.trim() === origin ? URL.parse(origin) : null;
  if (base?.protocol !== 'https:' || base.href !== base.origin + '/' || !matches(INSTANCE, instance) ||
      !matches(API_KEY, apiKey) || !matches(TEMPLATE, templateName) || !matches(LANGUAGE, language)) {
    throw new TypeError('Invalid Buddy WhatsApp transport configuration.');
  }
  return { base, instance, apiKey, templateName, language };
}

// Dispatch one approved template per call. The caller owns recipient proof, consent and the
// durable attempt record. Template variables, if needed later, must match the approved template.
export function createProgressWhatsAppTransport({
  fetchImpl = globalThis.fetch, timeoutMs = 10_000, ...options
} = {}) {
  const { base, instance, apiKey, templateName, language } = whatsappEvolutionConfig(options);
  if (typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) {
    throw new TypeError('Invalid Buddy WhatsApp transport configuration.');
  }
  const endpoint = new URL(`/message/sendTemplate/${instance}`, base).href;
  const headers = { apikey: apiKey, 'content-type': 'application/json', accept: 'application/json' };

  async function send(to, signal) {
    try {
      return await classify(await fetchImpl(endpoint, {
        method: 'POST', headers: { ...headers }, redirect: 'manual', signal,
        body: JSON.stringify({ number: to.slice(1), name: templateName, language, components: [] }),
      }));
    } catch {
      return ambiguous('network');
    }
  }

  return async function deliver(message, { signal } = {}) {
    const to = message?.to;
    if (!validWhatsAppRecipient(to)) return rejected('invalid-recipient');
    if (signal?.aborted) return rejected('cancelled');

    const controller = new AbortController();
    let timer;
    let onAbort;
    const interrupted = new Promise(resolve => {
      const finish = code => {
        resolve(ambiguous(code));
        controller.abort();
      };
      onAbort = () => finish('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('timeout'), timeoutMs);
    });
    try {
      return await Promise.race([interrupted, send(to, controller.signal)]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}
