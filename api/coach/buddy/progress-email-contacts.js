import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { maskEmail, normalizeEmail } from '../../password.js';
import { trackProgressVerificationRequests } from './progress-verification-requests.js';

const MINUTE = 60_000;
const CODE_TTL = 15 * MINUTE;
const SEND_COOLDOWN = MINUTE;
const SEND_WINDOW = 60 * MINUTE;
const MAX_SENDS = 4;
const MAX_ATTEMPTS = 5;
const CODE = /^[A-Za-z0-9_-]{22}$/;
const TOTALS_CONSENT = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const CADENCES = new Set(['weekly', 'monthly', 'both']);
const OFF = { cadence: 'off', timeZone: null };
const PERIODS = ['week', 'month'];

const validEpoch = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const validDigest = value => typeof value === 'string' && DIGEST.test(value);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const covers = (cadence, period) => cadence === 'both' || cadence === (period === 'week' ? 'weekly' : 'monthly');

function validZone(value) {
  if (typeof value !== 'string' || value.length > 128 || !ZONE.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}

function requestedSettings(body) {
  if (!isObject(body) || Object.keys(body).some(key => !Object.hasOwn(OFF, key) && key !== 'includeTotals')) return null;
  const { cadence, timeZone, includeTotals } = body;
  if (Object.hasOwn(body, 'includeTotals') && typeof includeTotals !== 'boolean') return null;
  if (cadence === 'off') return includeTotals === true ? null : OFF;
  if (!CADENCES.has(cadence) || !validZone(timeZone)) return null;
  return { cadence, timeZone, includeTotals };
}

const empty = () => ({ contacts: new Map(), rates: new Map() });
const accountKey = uid => 'account:' + uid;
const addressKey = address => 'address:' + address;
const recent = (times, at) => (times || []).filter(time => time > at - SEND_WINDOW);

function validContact(contact) {
  if (!isObject(contact) || !validDigest(contact.address)) return false;
  const { verifiedAt, pending, preference, receiptGeneration } = contact;
  if (verifiedAt !== null && !validEpoch(verifiedAt)) return false;
  if (Object.hasOwn(contact, 'receiptGeneration') && (verifiedAt === null || !validDigest(receiptGeneration))) return false;
  if (pending !== null && (!validDigest(pending?.digest) || !validEpoch(pending?.expiresAt) ||
      !Number.isInteger(pending?.attempts) || pending.attempts < 0 || pending.attempts >= MAX_ATTEMPTS)) return false;
  if (verifiedAt === null) return preference === null && pending !== null;
  return pending === null && (preference === null || (CADENCES.has(preference?.cadence) && validZone(preference.timeZone) &&
    (!Object.hasOwn(preference, 'totalsConsent') ||
      (typeof preference.totalsConsent === 'string' && TOTALS_CONSENT.test(preference.totalsConsent))) &&
    PERIODS.every(period => covers(preference.cadence, period) ? validEpoch(preference.since?.[period]) : preference.since?.[period] === null)));
}

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
  const store = JSON.parse(raw);
  if (store?.version !== 1 || !Array.isArray(store.contacts) || !Array.isArray(store.rates)) {
    throw new Error('Invalid Buddy progress email store');
  }
  const contacts = new Map(store.contacts);
  const rates = new Map(store.rates);
  if (contacts.size !== store.contacts.length || rates.size !== store.rates.length ||
      [...contacts].some(([uid, contact]) => typeof uid !== 'string' || !uid || !validContact(contact)) ||
      [...rates].some(([key, times]) => typeof key !== 'string' ||
        !(key.startsWith('account:') && key.length > 8 || key.startsWith('address:') && validDigest(key.slice(8))) ||
        !Array.isArray(times) || times.length > MAX_SENDS || !times.every(validEpoch))) {
    throw new Error('Invalid Buddy progress email records');
  }
  return { contacts, rates };
}

function retryAt(times, at) {
  const sorted = recent(times, at).sort((a, b) => a - b);
  const last = sorted.at(-1);
  const cooldown = last === undefined ? at : last + SEND_COOLDOWN;
  return sorted.length >= MAX_SENDS ? Math.max(cooldown, sorted[0] + SEND_WINDOW) : cooldown;
}

function currentContact(context, store) {
  const record = store.contacts.get(context.uid);
  return context.address && record?.address === context.address ? record : null;
}

/** The login address identifies a destination. Only a completed inbox challenge verifies it. */
export function createBuddyProgressEmailContacts({
  dataDir, json, readBody, readSession, userById, emailFor, sendVerification, digestKey,
  now = Date.now, enabled = () => true, accountAllowed = () => true, onPreferenceChange = () => {},
  onOptOut = () => {}, onError = () => {},
}) {
  if (!(typeof digestKey === 'string' || Buffer.isBuffer(digestKey)) || Buffer.byteLength(digestKey) < 16) {
    throw new TypeError('Buddy progress email digest key missing');
  }
  const file = path.join(dataDir, 'buddy-progress-email-contacts.json');
  let state;
  const verificationRequests = trackProgressVerificationRequests();
  const store = () => state ??= load(file);
  const digest = (purpose, ...parts) => createHmac('sha256', digestKey)
    .update(JSON.stringify(['buddy-progress-email', purpose, ...parts])).digest('hex');

  function commit(next, at) {
    const contacts = new Map([...next.contacts].filter(([, contact]) => !contact.pending || contact.pending.expiresAt > at));
    const rates = new Map();
    for (const [key, times] of next.rates) {
      const eligible = recent(times, at);
      if (eligible.length) rates.set(key, eligible);
    }
    atomicWrite(file, JSON.stringify({ version: 1, contacts: [...contacts], rates: [...rates] }), 0o600);
    state = { contacts, rates };
  }

  function activeUser(uid) {
    const user = uid && userById(uid);
    return !!user && !user.disabled;
  }

  function contextFor(uid) {
    if (!activeUser(uid)) return null;
    const source = emailFor(uid);
    const email = typeof source === 'string' && !CONTROL.test(source) ? normalizeEmail(source) : null;
    return { uid, email, address: email ? digest('address', email) : null };
  }

  const receiptGenerationFor = ({ uid, address }, codeDigest) => digest('receipt-generation', uid, address, codeDigest);

  function contactStatus(context, record) {
    const { email } = context;
    const verified = validEpoch(record?.verifiedAt);
    const preference = verified ? record.preference : null;
    const { cadence, timeZone } = preference || OFF;
    const pending = record?.pending;
    const pendingActive = pending?.expiresAt > now();
    const generation = pendingActive ? receiptGenerationFor(context, pending.digest) : record?.receiptGeneration;
    // This marker correlates authenticated status to one inbox challenge without exposing its code or receipt binding.
    const verificationId = generation && digest('verification-status', context.uid, context.address, generation);
    return { emailMasked: email ? maskEmail(email) : null, verified, cadence, timeZone,
      includeTotals: !!preference?.totalsConsent, ...(pendingActive ? { expiresAt: pending.expiresAt } : {}),
      ...(verificationId ? { verificationId } : {}) };
  }

  function owner(req, res) {
    if (!enabled()) { json(res, 404, { code: 'buddy-progress-email-unavailable' }); return null; }
    const uid = readSession(req)?.id;
    if (uid && !accountAllowed(uid)) { json(res, 404, { code: 'buddy-progress-email-unavailable' }); return null; }
    const context = contextFor(uid);
    if (!context) { json(res, 401, { error: 'not signed in' }); return null; }
    return context;
  }

  function sameOwner(req, res, original, withAddress = false) {
    const current = owner(req, res);
    if (!current) return false;
    if (current.uid !== original.uid) { json(res, 401, { error: 'not signed in' }); return false; }
    if (withAddress && current.address !== original.address) {
      json(res, 409, { code: 'buddy-progress-email-changed' }); return false;
    }
    return true;
  }

  function reportError(area) {
    try { onError(area); } catch { /* Reporting cannot change a consent decision. */ }
  }

  function unavailable(res, area = 'store') {
    reportError(area);
    return json(res, 503, { code: 'buddy-progress-email-unavailable' });
  }

  function updateContact(uid, value, at) {
    const previous = store();
    const contacts = new Map(previous.contacts);
    if (value) contacts.set(uid, value);
    else if (!contacts.delete(uid)) return;
    commit({ ...previous, contacts }, at);
  }

  function unlinkContact(uid, recordOptOut) {
    const wasActive = recordOptOut && !!store().contacts.get(uid)?.preference;
    updateContact(uid, null, now());
    verificationRequests.cancel(uid);
    if (wasActive) {
      try { void Promise.resolve(onOptOut(uid)).catch(() => {}); }
      catch { /* Revoking consent cannot depend on metrics. */ }
    }
  }

  function notifyPreferenceChange(uid) {
    // Delivery rechecks the durable consent before sending or binding a receipt. A queue failure cannot undo it.
    try { void Promise.resolve(onPreferenceChange(uid)).catch(() => reportError('invalidate')); }
    catch { reportError('invalidate'); }
  }

  function invalidate(uid, { recordOptOut = false } = {}) {
    unlinkContact(uid, recordOptOut);
    notifyPreferenceChange(uid);
  }

  function canRevoke(uid) {
    if (!activeUser(uid)) return false;
    try {
      const contact = store().contacts.get(uid);
      return validEpoch(contact?.verifiedAt) || contact?.pending?.expiresAt > now();
    } catch { reportError('store'); return false; }
  }

  function removeUser(uid) {
    const previous = store();
    const contacts = new Map(previous.contacts);
    const rates = new Map(previous.rates);
    const removedContact = contacts.delete(uid);
    const removedAccountRate = rates.delete(accountKey(uid));
    // Keep only the short-lived, non-reversible inbox budget across account deletion.
    if (removedContact || removedAccountRate) commit({ contacts, rates }, now());
    verificationRequests.cancel(uid);
  }

  function destinationFor(uid, { forReceipt = false } = {}) {
    if (!forReceipt && (!enabled() || !accountAllowed(uid))) return null;
    const context = contextFor(uid);
    if (!context?.email) return null;
    try {
      const contact = currentContact(context, store());
      if (!validEpoch(contact?.verifiedAt) || !contact.preference) return null;
      const { cadence, timeZone, since, totalsConsent } = contact.preference;
      const { verifiedAt } = contact;
      const receiptGeneration = contact.receiptGeneration ?? digest('legacy-receipt-generation', uid, contact.address, verifiedAt);
      return { email: context.email, cadence, timeZone, since: { ...since }, verifiedAt, receiptGeneration,
        ...(totalsConsent ? { totalsConsent } : {}) };
    } catch (error) {
      if (forReceipt) throw error;
      onError('store');
      return null;
    }
  }

  const routes = {
    'GET /api/buddy/progress/email': async (req, res) => {
      const context = owner(req, res);
      if (!context) return;
      try { return json(res, 200, contactStatus(context, currentContact(context, store()))); }
      catch { return unavailable(res); }
    },
    'PUT /api/buddy/progress/email': async (req, res) => {
      const context = owner(req, res);
      if (!context) return;
      const settings = requestedSettings(await readBody(req, { limit: 1024 }));
      if (!sameOwner(req, res, context, settings?.cadence !== 'off')) return;
      if (!settings) return json(res, 400, { code: 'buddy-progress-email-preference-invalid' });
      try {
        const contact = currentContact(context, store());
        const { cadence, timeZone, includeTotals } = settings;
        if (cadence === 'off') {
          invalidate(context.uid, { recordOptOut: true });
          return json(res, 200, contactStatus(context, null));
        }
        if (!validEpoch(contact?.verifiedAt)) return json(res, 409, { code: 'buddy-progress-email-verification-required' });
        const at = now();
        const since = Object.fromEntries(PERIODS.map(period => [
          period, covers(cadence, period) ? contact.preference?.since[period] ?? at : null,
        ]));
        // The queue uses this token to reject a claimed message from an earlier opt-in.
        let totalsConsent = contact.preference?.totalsConsent;
        if (includeTotals === false) totalsConsent = undefined;
        if (includeTotals === true && !totalsConsent) totalsConsent = randomBytes(16).toString('base64url');
        const preference = { cadence, timeZone, since, ...(totalsConsent ? { totalsConsent } : {}) };
        if (JSON.stringify(preference) !== JSON.stringify(contact.preference)) {
          updateContact(context.uid, { ...contact, preference }, at);
          notifyPreferenceChange(context.uid);
        }
        return json(res, 200, contactStatus(context, { ...contact, preference }));
      } catch { return unavailable(res); }
    },
    'DELETE /api/buddy/progress/email': async (req, res) => {
      const context = owner(req, res);
      if (!context) return;
      try {
        invalidate(context.uid, { recordOptOut: true });
        return json(res, 200, contactStatus(context, null));
      } catch { return unavailable(res); }
    },
    'DELETE /api/buddy/progress/email/subscription': async (req, res) => {
      const uid = readSession(req)?.id;
      if (!activeUser(uid)) return json(res, 401, { error: 'not signed in' });
      try { invalidate(uid, { recordOptOut: true }); }
      catch { return unavailable(res); }
      return json(res, 200, { ok: true });
    },
    'POST /api/buddy/progress/email/verify/request': async (req, res) => {
      const context = owner(req, res);
      if (!context) return;
      const { uid, email, address } = context;
      // Bind the request to its place before reading the body. A concurrent cancellation
      // removes this group, even when there was no stored verification to delete yet.
      const finish = verificationRequests.begin(uid);
      let body, current;
      try { body = await readBody(req, { limit: 256 }); }
      finally { current = finish(); }
      if (!sameOwner(req, res, context, true)) return;
      if (!isObject(body) || Object.keys(body).length) return json(res, 400, { code: 'buddy-progress-email-request-invalid' });
      if (!current) return json(res, 409, { code: 'buddy-progress-email-verification-required' });
      if (!email) return json(res, 409, { code: 'buddy-progress-email-required' });
      const at = now();
      const keys = [accountKey(uid), addressKey(address)];
      let code, expiresAt;
      try {
        const previous = store();
        const contact = currentContact(context, previous);
        if (validEpoch(contact?.verifiedAt)) return json(res, 200, contactStatus(context, contact));
        const nextAllowedAt = Math.max(...keys.map(key => retryAt(previous.rates.get(key), at)));
        if (nextAllowedAt > at) {
          res.setHeader?.('Retry-After', Math.ceil((nextAllowedAt - at) / 1000));
          return json(res, 429, { code: 'rate-limited' });
        }
        code = randomBytes(16).toString('base64url');
        expiresAt = at + CODE_TTL;
        const contacts = new Map(previous.contacts);
        contacts.set(uid, { address, verifiedAt: null, pending: { digest: digest('code', uid, address, code), expiresAt, attempts: 0 }, preference: null });
        const rates = new Map(previous.rates);
        for (const key of keys) rates.set(key, [...recent(rates.get(key), at), at]);
        // Persist before contacting the sender. A failure may hide an accepted message, and an
        // immediate retry must still respect this account's and inbox's cooldown.
        commit({ contacts, rates }, at);
      } catch { return unavailable(res); }
      try {
        await sendVerification({ uid, email, code, expiresAt, idempotencyKey: digest('send', uid, address, at) });
      } catch { return unavailable(res, 'send'); }
      if (!sameOwner(req, res, context, true)) return;
      const status = contactStatus(context, currentContact(context, store()));
      return json(res, status.expiresAt === expiresAt ? 202 : 200, status);
    },
    'POST /api/buddy/progress/email/verify/confirm': async (req, res) => {
      const context = owner(req, res);
      if (!context) return;
      const body = await readBody(req, { limit: 256 });
      if (!sameOwner(req, res, context, true)) return;
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      const invalid = () => json(res, 400, { code: 'buddy-progress-email-code-invalid' });
      if (!isObject(body) || Object.keys(body).length !== 1 || !CODE.test(code)) return invalid();
      const { uid, address } = context;
      try {
        const contact = currentContact(context, store());
        const pending = contact?.pending;
        const at = now();
        if (!pending || pending.expiresAt <= at) return invalid();
        const match = timingSafeEqual(Buffer.from(pending.digest, 'hex'), Buffer.from(digest('code', uid, address, code), 'hex'));
        if (!match) {
          const attempts = pending.attempts + 1;
          updateContact(uid, attempts < MAX_ATTEMPTS ? { ...contact, pending: { ...pending, attempts } } : null, at);
          return invalid();
        }
        const verified = { ...contact, verifiedAt: at, pending: null, receiptGeneration: receiptGenerationFor(context, pending.digest) };
        updateContact(uid, verified, at);
        return json(res, 200, contactStatus(context, verified));
      } catch { return unavailable(res); }
    },
  };

  return { routes, destinationFor, canRevoke, invalidate, removeUser };
}
