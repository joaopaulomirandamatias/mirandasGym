import { createHash, timingSafeEqual } from 'node:crypto';

const API = 'https://api-sandbox.asaas.com/v3';
const CHECKOUT_ORIGIN = 'https://sandbox.asaas.com';
const CHECKOUT_PATH = '/checkoutSession/show';
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const EVENT_ID = /^[A-Za-z0-9_&-]{1,200}$/; // The event ID can end with "&<sequence>".
const STATES = /^[A-Z][A-Z_]{0,63}$/;
const checkoutTextGraphemes = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
const EVENT_RESOURCE = new Map(Object.entries({
  CHECKOUT_CREATED: 'checkout',
  CHECKOUT_PAID: 'checkout',
  CHECKOUT_CANCELED: 'checkout',
  CHECKOUT_EXPIRED: 'checkout',
  PAYMENT_CREATED: 'payment',
  PAYMENT_CONFIRMED: 'payment',
  PAYMENT_RECEIVED: 'payment',
  PAYMENT_OVERDUE: 'payment',
  PAYMENT_DELETED: 'payment',
  PAYMENT_RESTORED: 'payment',
  PAYMENT_CREDIT_CARD_CAPTURE_REFUSED: 'payment',
  PAYMENT_REFUNDED: 'payment',
  PAYMENT_PARTIALLY_REFUNDED: 'payment',
  PAYMENT_REFUND_IN_PROGRESS: 'payment',
  PAYMENT_REFUND_DENIED: 'payment',
  PAYMENT_CHARGEBACK_REQUESTED: 'payment',
  PAYMENT_CHARGEBACK_DISPUTE: 'payment',
  PAYMENT_AWAITING_CHARGEBACK_REVERSAL: 'payment',
  PAYMENT_UPDATED: 'payment',
  PAYMENT_SPLIT_DONE: 'payment',
  PAYMENT_SPLIT_CANCELLED: 'payment',
  PAYMENT_SPLIT_DIVERGENCE_BLOCK: 'payment',
  PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED: 'payment',
  SUBSCRIPTION_SPLIT_DISABLED: 'subscription',
  SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK: 'subscription',
  SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED: 'subscription',
  SUBSCRIPTION_CREATED: 'subscription',
  SUBSCRIPTION_UPDATED: 'subscription',
  SUBSCRIPTION_INACTIVATED: 'subscription',
  SUBSCRIPTION_DELETED: 'subscription',
}));

export class AsaasError extends Error {
  constructor(message, code, status, upstreamStatus) {
    super(message);
    this.name = 'AsaasError';
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

const badRequest = message => new AsaasError(message, 'asaas-invalid-request', 400);
const badResponse = () => new AsaasError('Asaas returned an unexpected response.', 'asaas-invalid-response', 502);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idOf = value => typeof value === 'string' && ID.test(value) ? value : null;
const stateOf = value => typeof value === 'string' && STATES.test(value) ? value : null;
const referenceOf = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const eventTimeOf = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value) ? value.replace(' ', 'T') : null;

function dateOf(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value ? value : null;
}

function centsOf(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parts = /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!parts) return null;
  const cents = Number(parts[1]) * 100 + Number((parts[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

function refundedCentsOf(refunds) {
  if (refunds == null) return 0;
  if (!Array.isArray(refunds)) return null;
  let total = 0;
  for (const refund of refunds) {
    if (!object(refund) || !stateOf(refund.status)) return null;
    if (refund.status !== 'DONE') continue;
    const cents = centsOf(refund.value);
    if (cents === null || !Number.isSafeInteger(total + cents)) return null;
    total += cents;
  }
  return total;
}

function normalizeCheckout(raw) {
  const reference = referenceOf(raw.externalReference);
  return {
    id: idOf(raw.id), status: stateOf(raw.status), reference,
    ...(raw.externalReference && !reference ? { invalidReference: true } : {}),
    chargeTypes: Array.isArray(raw.chargeTypes) ? raw.chargeTypes.map(stateOf).filter(Boolean) : [],
  };
}

function normalizePayment(raw) {
  const reference = referenceOf(raw.externalReference);
  const checkoutId = idOf(raw.checkoutSession);
  const subscriptionId = idOf(raw.subscription);
  return {
    id: idOf(raw.id), status: stateOf(raw.status), billingType: stateOf(raw.billingType),
    amountCents: centsOf(raw.value), reference,
    ...(raw.externalReference && !reference ? { invalidReference: true } : {}),
    refundedAmountCents: refundedCentsOf(raw.refunds),
    refundPending: Array.isArray(raw.refunds) && raw.refunds.some(refund => refund?.status === 'PENDING'),
    refundsValid: raw.refunds == null || (Array.isArray(raw.refunds) && raw.refunds.every(refund => ['DONE', 'PENDING', 'CANCELLED'].includes(refund?.status))),
    detached: raw.subscription == null && raw.installment == null,
    ...(raw.installment != null ? { installmentLinked: true } : {}),
    checkoutId, subscriptionId,
    ...((raw.checkoutSession != null && !checkoutId) || (raw.subscription != null && !subscriptionId) ? { invalidLink: true } : {}),
    dueDate: dateOf(raw.dueDate), originalDueDate: dateOf(raw.originalDueDate),
    paymentDate: dateOf(raw.paymentDate), deleted: raw.deleted === true,
  };
}

function normalizeSubscription(raw) {
  const reference = referenceOf(raw.externalReference);
  return {
    id: idOf(raw.id), status: stateOf(raw.status), amountCents: centsOf(raw.value),
    reference, nextDueDate: dateOf(raw.nextDueDate),
    ...(raw.externalReference != null && raw.externalReference !== '' && !reference ? { invalidReference: true } : {}),
    cycle: stateOf(raw.cycle), billingType: stateOf(raw.billingType), deleted: raw.deleted === true,
  };
}

function normalizePaidSplit(raw) {
  const walletId = idOf(raw.walletId);
  const paymentId = idOf(raw.payment?.id);
  const paymentReference = referenceOf(raw.payment?.externalReference);
  if (!walletId || !paymentId || (raw.payment.externalReference != null && !paymentReference) ||
      (raw.fixedValue != null && centsOf(raw.fixedValue) === null) ||
      (raw.totalValue != null && centsOf(raw.totalValue) === null) ||
      (raw.percentualValue != null && ((typeof raw.percentualValue !== 'number' && typeof raw.percentualValue !== 'string') ||
        !/^\d{1,3}(?:\.\d{1,4})?$/.test(String(raw.percentualValue)) || Number(raw.percentualValue) > 100))) throw badResponse();
  return {
    id: idOf(raw.id), status: stateOf(raw.status), walletId, paymentId, paymentReference,
    fixedValue: raw.fixedValue ?? null, percentualValue: raw.percentualValue ?? null, totalValue: raw.totalValue ?? null,
  };
}

const normalizeResource = { checkout: normalizeCheckout, payment: normalizePayment, subscription: normalizeSubscription };

export function asaasBillingWebhookEvents({ recurring, split }) {
  return [...EVENT_RESOURCE].filter(([event, resource]) => (recurring || resource !== 'subscription') &&
    (split || !event.includes('_SPLIT_'))).map(([event]) => event);
}

/** Project the fields used in reconciliation. Authenticate before calling this on a webhook. */
export function normalizeAsaasWebhook(body, { strictLinks = false } = {}) {
  const resource = EVENT_RESOURCE.get(body?.event);
  if (!resource && typeof body?.event === 'string' && STATES.test(body.event)) return null;
  if (resource && typeof body.id === 'string' && EVENT_ID.test(body.id) && object(body[resource])) {
    const raw = body[resource];
    const item = normalizeResource[resource](raw);
    if (strictLinks) {
      if (raw.externalReference != null && raw.externalReference !== '' && !item.reference) item.invalidReference = true;
      if (resource === 'checkout' && ((raw.status != null && !item.status) || (raw.chargeTypes != null &&
          (!Array.isArray(raw.chargeTypes) || item.chargeTypes.length !== raw.chargeTypes.length)))) item.invalidLink = true;
    }
    const at = eventTimeOf(body.dateCreated);
    const splitId = idOf(body.additionalInfo?.splitId);
    if (item.id) return { id: body.id, type: body.event, ...(at ? { at } : {}), ...(splitId ? { splitId } : {}), [resource]: item };
  }
  throw new AsaasError('Invalid Asaas event.', 'asaas-invalid-event', 400);
}

function callbackUrl(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw badRequest('Invalid checkout return URL.');
  return url.href;
}

function fitCheckoutText(value, maxLength) {
  if (value.length <= maxLength) return value;
  const end = checkoutTextGraphemes.segment(value).containing(maxLength - 1).index;
  const wordEnd = value.lastIndexOf(' ', end);
  // Keep a whole word when possible without discarding most of the available space.
  const cutoff = wordEnd >= maxLength / 2 ? wordEnd : end;
  return value.slice(0, cutoff).trimEnd() + '…';
}

const dateBrazil = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

export function asaasSandboxCheckoutUrl(id, link) {
  if (!idOf(id)) throw badRequest('Invalid Asaas checkout ID.');
  const url = typeof link === 'string' && URL.parse(link);
  if (url && url.origin === CHECKOUT_ORIGIN && !url.username && !url.password && !url.hash) {
    if (url.pathname === `${CHECKOUT_PATH}/${id}` && !url.search) return url.href;
    if (url.pathname === CHECKOUT_PATH && url.search === `?id=${id}`) return url.href;
  }
  return `${CHECKOUT_ORIGIN}${CHECKOUT_PATH}?id=${id}`;
}

const digest = value => createHash('sha256').update(value, 'utf8').digest();

export function createAsaasWebhookVerifier(webhookToken) {
  const tokenConfigured = typeof webhookToken === 'string' && webhookToken.length > 0;
  const tokenDigest = digest(tokenConfigured ? webhookToken : '');

  return function verifyWebhookToken(token) {
    const present = typeof token === 'string' && token.length > 0 && token.length <= 4096;
    const equal = timingSafeEqual(tokenDigest, digest(present ? token : ''));
    return equal && present && tokenConfigured;
  };
}

export function createAsaasSandbox({ apiKey, webhookToken, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 10000 } = {}) {
  const verifyWebhookToken = createAsaasWebhookVerifier(webhookToken);

  async function request(path, { body, allowMissing = false, method = 'GET' } = {}) {
    if (typeof apiKey !== 'string' || !apiKey || /\s/.test(apiKey)) {
      throw new AsaasError('Asaas Sandbox credentials are missing or invalid.', 'asaas-unconfigured', 503);
    }
    const headers = { accept: 'application/json', access_token: apiKey, 'user-agent': 'BudBoost' };
    const options = { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) };
    if (body) {
      options.method = 'POST';
      options.body = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    let response;
    try { response = await fetchImpl(API + path, options); }
    catch { throw new AsaasError('Asaas Sandbox could not be reached.', 'asaas-unavailable', 503); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (allowMissing && response.status === 404) return null;
      const unavailable = response.status === 429 || response.status >= 500;
      throw new AsaasError('Asaas Sandbox refused the request.', 'asaas-request-failed', unavailable ? 503 : 502, response.status);
    }
    let data;
    try { data = await response.json(); }
    catch { throw badResponse(); }
    if (!object(data)) throw badResponse();
    return data;
  }

  async function createCheckout({ kind, reference, amountCents, name, description, callback, minutesToExpire = 30,
    nextDueDate, split, customerId, billingTypes } = {}) {
    const recurring = kind === 'subscription';
    if (!recurring && kind !== 'topup') throw badRequest('Invalid checkout kind.');
    if (billingTypes !== undefined && (recurring || !Array.isArray(billingTypes) ||
        !billingTypes.length || billingTypes.length > 2 || new Set(billingTypes).size !== billingTypes.length ||
        billingTypes.some(method => method !== 'CREDIT_CARD' && method !== 'PIX'))) {
      throw badRequest('Invalid checkout payment methods.');
    }
    if (!referenceOf(reference)) throw badRequest('Invalid checkout reference.');
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || centsOf(amountCents / 100) !== amountCents) throw badRequest('Invalid checkout amount.');
    if (!Number.isInteger(minutesToExpire) || minutesToExpire < 10 || minutesToExpire > 1440) throw badRequest('Invalid checkout expiration.');
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || (description !== undefined && (typeof description !== 'string' || description.length > 500))) {
      throw badRequest('Invalid checkout description.');
    }
    const label = name.trim();
    const itemName = fitCheckoutText(label, 30);
    const details = description?.trim() || label;
    const itemDescription = itemName !== label && details !== label ? `${label} · ${details}` : details;
    const body = {
      billingTypes: billingTypes ?? ['CREDIT_CARD'], chargeTypes: [recurring ? 'RECURRENT' : 'DETACHED'],
      minutesToExpire, externalReference: reference,
      callback: {
        successUrl: callbackUrl(callback?.successUrl), cancelUrl: callbackUrl(callback?.cancelUrl),
        expiredUrl: callbackUrl(callback?.expiredUrl),
      },
      items: [{ name: itemName, description: fitCheckoutText(itemDescription, 150), quantity: 1, value: amountCents / 100 }],
    };
    if (recurring) {
      const dueDate = dateOf(nextDueDate ?? dateBrazil.format(now()));
      if (!dueDate) throw badRequest('Invalid first subscription due date.');
      body.subscription = { cycle: 'MONTHLY', nextDueDate: dueDate };
    }
    if (split != null) {
      const { walletId, fixedValue, percentualValue } = split;
      const fixed = fixedValue != null;
      if (!recurring || !idOf(walletId) || (fixed && percentualValue != null) ||
          (fixed ? !(centsOf(fixedValue) > 0) : !Number.isFinite(percentualValue) || percentualValue <= 0 || percentualValue > 100 ||
           !/^\d{1,3}(?:\.\d{1,4})?$/.test(String(percentualValue)))) throw badRequest('Invalid recurring checkout split.');
      body.splits = [{ walletId, ...(fixed ? { fixedValue } : { percentualValue }) }];
    }
    if (customerId != null) {
      if (!idOf(customerId) || !customerId.startsWith('cus_')) throw badRequest('Invalid checkout customer.');
      body.customer = customerId;
    }
    const data = await request('/checkouts', { body });
    const id = idOf(data.id);
    if (!id) throw badResponse();
    return { id, url: asaasSandboxCheckoutUrl(id, data.link) };
  }

  async function lookup(collection, id, project) {
    if (!idOf(id)) throw badRequest('Invalid Asaas resource ID.');
    const data = await request(`/${collection}/${id}`, { allowMissing: true });
    if (!data) return null;
    const resource = project(data);
    if (resource.id !== id || !resource.status) throw badResponse();
    return resource;
  }

  async function listCheckoutPayments(checkoutId) {
    if (!idOf(checkoutId)) throw badRequest('Invalid Asaas checkout ID.');
    const query = new URLSearchParams({ checkoutSession: checkoutId, limit: '10' });
    const result = await request(`/payments?${query}`);
    if (!Array.isArray(result.data) || result.data.length > 10 || result.hasMore === true) throw badResponse();
    return result.data.filter(object).map(normalizePayment).filter(p => p.id && p.checkoutId === checkoutId);
  }

  async function cancelSubscription(id) {
    if (!idOf(id)) throw badRequest('Invalid Asaas subscription ID.');
    const result = await request(`/subscriptions/${id}`, { method: 'DELETE', allowMissing: true });
    if (result && (result.id !== id || result.deleted !== true)) throw badResponse();
  }

  async function cancelCheckout(id) {
    if (!idOf(id)) throw badRequest('Invalid Asaas checkout ID.');
    return request(`/checkouts/${id}/cancel`, { method: 'POST', allowMissing: true });
  }

  async function walletIds() {
    const result = await request('/wallets/');
    if (!Array.isArray(result.data) || result.hasMore === true || result.data.some(item => !idOf(item?.id))) throw badResponse();
    return result.data.map(item => item.id.toLowerCase());
  }

  async function customerStatus(id) {
    if (!idOf(id) || !id.startsWith('cus_')) throw badRequest('Invalid Asaas customer ID.');
    const customer = await request(`/customers/${id}`, { allowMissing: true });
    if (!customer) return 'missing';
    if (customer.id !== id || (customer.deleted != null && typeof customer.deleted !== 'boolean')) throw badResponse();
    return customer.deleted === true ? 'deleted' : 'confirmed';
  }

  async function webhookRegistrations(endpoint) {
    const target = callbackUrl(endpoint);
    const matches = [];
    const limit = 100;
    let offset = 0;
    for (let page = 0; page < 4; page++) {
      const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      const result = await request(`/webhooks?${query}`);
      if (!Array.isArray(result.data) || result.data.length > limit || typeof result.hasMore !== 'boolean' ||
          (result.hasMore && !result.data.length)) throw badResponse();
      for (const item of result.data) {
        if (!object(item) || typeof item.url !== 'string' || URL.parse(item.url)?.href !== target) continue;
        if (!Array.isArray(item.events) || item.events.some(event => typeof event !== 'string')) throw badResponse();
        matches.push({
          enabled: typeof item.enabled === 'boolean' ? item.enabled : null,
          interrupted: typeof item.interrupted === 'boolean' ? item.interrupted : null,
          apiVersion: Number.isSafeInteger(item.apiVersion) ? item.apiVersion : null,
          hasAuthToken: typeof item.hasAuthToken === 'boolean' ? item.hasAuthToken : null,
          events: item.events.filter(event => EVENT_RESOURCE.has(event))
        });
      }
      if (!result.hasMore) return matches;
      offset += result.data.length;
    }
    throw new AsaasError('Asaas has more webhook registrations than the preflight can verify.', 'asaas-webhook-list-incomplete', 503);
  }

  return {
    createCheckout, verifyWebhookToken, listCheckoutPayments, cancelSubscription, cancelCheckout, walletIds, customerStatus, webhookRegistrations,
    lookupPayment: id => lookup('payments', id, normalizePayment),
    // The Personal reconciler validates monetary details and keeps its own whitelisted projection.
    lookupPersonalSplitPayment: id => lookup('payments', id, payment => payment),
    lookupPersonalSplitSubscription: id => lookup('subscriptions', id, subscription => subscription),
    lookupPersonalPaidSplit: id => lookup('payments/splits/paid', id, normalizePaidSplit),
    lookupSubscription: id => lookup('subscriptions', id, normalizeSubscription),
  };
}
