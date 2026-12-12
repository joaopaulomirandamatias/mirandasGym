import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;
const BODY_LIMIT = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SVIX_ID = /^[A-Za-z0-9_-]{1,256}$/;
const SVIX_TIMESTAMP = /^\d{1,15}$/;
const EMAIL_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const JOB_KEY = /^[a-f\d]{64}$/i;
const EVENT_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const STATUSES = new Map([
  ['email.delivered', 'delivered'],
  ['email.bounced', 'bounced'],
  ['email.failed', 'failed'],
  ['email.suppressed', 'suppressed'],
]);

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function decodeBase64(value) {
  if (!matches(BASE64, value)) return null;
  const decoded = Buffer.from(value, 'base64');
  const encoded = decoded.toString('base64');
  return value === encoded || value === encoded.replace(/=+$/, '') ? decoded : null;
}

function eventTime(value) {
  if (!matches(EVENT_TIME, value)) return NaN;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return NaN;
  const day = value.slice(0, 10);
  const utcDay = new Date(day + 'T00:00:00Z');
  return utcDay.toISOString().slice(0, 10) === day ? at : NaN;
}

/** Authenticate the original Svix body before parsing the Resend event. */
export function createBuddyProgressEmailWebhook({ secret, readBody, json, onStatus, onError = () => {}, now = Date.now } = {}) {
  const key = typeof secret === 'string' && secret.startsWith('whsec_') ? decodeBase64(secret.slice(6)) : null;
  if (!key || key.length < 16 || [readBody, json, onStatus, onError, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Invalid Buddy Resend webhook configuration');
  }
  const refuse = (res, status, code) => json(res, status, { error: code, code });

  return async function handleResendProgressEmail(req, res) {
    const id = req.headers['svix-id'];
    const timestamp = req.headers['svix-timestamp'];
    const signature = req.headers['svix-signature'];
    const badSignature = () => refuse(res, 400, 'resend-signature-invalid');
    if (!matches(SVIX_ID, id) || !matches(SVIX_TIMESTAMP, timestamp) || typeof signature !== 'string') return badSignature();
    const age = Math.abs(Math.floor(now() / 1000) - Number(timestamp));
    if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) return badSignature();
    const signatures = signature.split(/\s+/).filter(part => part.startsWith('v1,'))
      .map(part => decodeBase64(part.slice(3))).filter(value => value?.length === 32);
    if (!signatures.length) return badSignature();
    const encoding = req.headers['content-encoding'];
    if (encoding && encoding !== 'identity') return refuse(res, 415, 'resend-encoding-refused');

    // readBody enforces the route's byte cap and handles transport errors centrally.
    const raw = await readBody(req, { bytes: true, limit: BODY_LIMIT });
    const expected = createHmac('sha256', key).update(id + '.' + timestamp + '.').update(raw).digest();
    if (!signatures.some(candidate => timingSafeEqual(candidate, expected))) return badSignature();

    let event;
    const badPayload = () => refuse(res, 400, 'resend-payload-invalid');
    try { event = JSON.parse(raw.toString('utf8')); }
    catch { return badPayload(); }
    if (!isObject(event)) return badPayload();

    const status = STATUSES.get(event.type);
    const tags = event.data?.tags;
    if (!status || !isObject(tags) || !Object.hasOwn(tags, 'buddy_progress_job')) return json(res, 200, { ok: true });
    const jobKey = tags.buddy_progress_job;
    const messageId = event.data.email_id;
    const occurredAt = eventTime(event.created_at);
    if (!matches(JOB_KEY, jobKey) || !matches(EMAIL_ID, messageId) || !Number.isFinite(occurredAt)) return badPayload();

    try { await onStatus({ jobKey: jobKey.toLowerCase(), messageId, status, occurredAt }); }
    catch {
      try { onError(); } catch { /* Diagnostics cannot change the retry response. */ }
      return refuse(res, 503, 'buddy-progress-email-unavailable');
    }
    return json(res, 200, { ok: true });
  };
}
