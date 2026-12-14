import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../durable.js';
import { trackProgressVerificationRequests } from './progress-verification-requests.js';

const MINUTE = 60_000;
const CODE_TTL = 15 * MINUTE;
const REQUEST_WINDOW = 60 * MINUTE;
const MAX_REQUESTS = 4;
const SCOPE = 'buddy-progress-whatsapp';
const UNAVAILABLE = SCOPE + '-unavailable';
const PHONE = /^\+[1-9]\d{6,14}$/;
const CODE = /^[A-Za-z0-9_-]{22}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UID = /^[A-Za-z0-9_-]{1,64}$/;
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const CADENCES = new Set(['weekly', 'monthly', 'both']);
const PERIODS = ['week', 'month'];
const OFF = Object.freeze({ cadence: 'off', timeZone: null, verified: false, phoneMasked: null, verificationPending: false });

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const validEpoch = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const covers = (cadence, period) => cadence === 'both' || cadence === (period === 'week' ? 'weekly' : 'monthly');
const recent = (times, at) => (times || []).filter(time => time > at - REQUEST_WINDOW);

function validZone(value) {
  if (typeof value !== 'string' || value.length > 128 || !ZONE.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}

function preferencesFrom(body) {
  if (!isObject(body) || Object.keys(body).some(key => key !== 'cadence' && key !== 'timeZone')) return null;
  if (body.cadence === 'off' && (body.timeZone === undefined || body.timeZone === null)) return OFF;
  if (!CADENCES.has(body.cadence) || !validZone(body.timeZone)) return null;
  return { cadence: body.cadence, timeZone: body.timeZone };
}

function validContact(contact) {
  if (!isObject(contact) || !matches(DIGEST, contact.address) || !validEpoch(contact.authorizedAt)) return false;
  if (Object.hasOwn(contact, 'senderGeneration') && !matches(DIGEST, contact.senderGeneration)) return false;
  if (contact.pending) {
    return contact.verifiedAt === null && contact.phone === null && contact.preference === null &&
      matches(DIGEST, contact.pending.digest) && validEpoch(contact.pending.expiresAt);
  }
  const { phone, preference } = contact;
  return contact.pending === null && validEpoch(contact.verifiedAt) &&
    matches(/^[a-f0-9]{24}$/, phone?.iv) && matches(/^(?:[a-f0-9]{2}){8,16}$/, phone?.value) &&
    matches(/^[a-f0-9]{32}$/, phone?.tag) &&
    (preference === null || (CADENCES.has(preference?.cadence) && validZone(preference.timeZone) &&
      PERIODS.every(period => covers(preference.cadence, period)
        ? validEpoch(preference.since?.[period]) : preference.since?.[period] === null)));
}

function withIndexes(contacts, rates, sender) {
  const pending = new Map();
  const verified = new Map();
  for (const [uid, contact] of contacts) {
    const index = contact.pending ? pending : verified;
    const key = contact.pending ? contact.pending.digest : contact.address;
    if (index.has(key)) throw new Error('Invalid duplicate Buddy WhatsApp contact');
    index.set(key, uid);
  }
  return { contacts, rates, pending, verified, sender };
}

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return withIndexes(new Map(), new Map());
    throw error;
  }
  const saved = JSON.parse(raw);
  if (saved?.version !== 1 || !Array.isArray(saved.contacts) || !Array.isArray(saved.rates) ||
      (Object.hasOwn(saved, 'sender') && (!matches(DIGEST, saved.sender?.identity) || !matches(DIGEST, saved.sender?.generation)))) {
    throw new Error('Invalid Buddy WhatsApp contact store');
  }
  const contacts = new Map(saved.contacts);
  const rates = new Map(saved.rates);
  if (contacts.size !== saved.contacts.length || rates.size !== saved.rates.length ||
      [...contacts].some(([uid, contact]) => !matches(UID, uid) || !validContact(contact)) ||
      [...rates].some(([key, times]) =>
        !matches(/^(?:account:[A-Za-z0-9_-]{1,64}|number:[a-f0-9]{64})$/, key) ||
        !Array.isArray(times) || times.length > MAX_REQUESTS || !times.every(validEpoch))) {
    throw new Error('Invalid Buddy WhatsApp contact records');
  }
  return withIndexes(contacts, rates, saved.sender);
}

function retryAt(times, at) {
  const sorted = recent(times, at).sort((a, b) => a - b);
  const last = sorted.at(-1);
  const cooldown = last === undefined ? at : last + MINUTE;
  return sorted.length >= MAX_REQUESTS ? Math.max(cooldown, sorted[0] + REQUEST_WINDOW) : cooldown;
}

/** Receipt of a WhatsApp message verifies the number; only the authenticated settings PUT opts in. */
export function createBuddyProgressWhatsAppContacts({
  dataDir, json, readBody, readSession, userById, businessNumber, digestKey, senderIdentity,
  now = Date.now, enabled = () => true, onError = () => {}, onChange = () => {}, onOptOut = () => {},
}) {
  if (!matches(PHONE, businessNumber) || (senderIdentity != null && !matches(DIGEST, senderIdentity)) ||
      !(typeof digestKey === 'string' || Buffer.isBuffer(digestKey)) || Buffer.byteLength(digestKey) < 16) {
    throw new TypeError('Invalid Buddy WhatsApp contact configuration');
  }
  const file = path.join(dataDir, 'buddy-progress-whatsapp-contacts.json');
  const verificationRequests = trackProgressVerificationRequests();
  let state;
  const mac = (purpose, ...parts) => createHmac('sha256', digestKey)
    .update(JSON.stringify([SCOPE, purpose, ...parts]));
  const addressOf = phone => mac('number', phone).digest('hex');
  const codeDigest = (address, code) => mac('code', address, code).digest('hex');
  const encryptionKey = mac('contact-encryption').digest();
  const associatedData = (uid, address) => Buffer.from(JSON.stringify([SCOPE, 1, uid, address]));

  function store() {
    state ??= load(file);
    if (senderIdentity && state.sender?.identity !== senderIdentity) {
      // A new generation keeps old consent from returning if the number is changed back.
      const generation = mac('sender-generation', senderIdentity, randomBytes(16).toString('hex')).digest('hex');
      const sender = { identity: senderIdentity, generation };
      if (state.contacts.size) commit(state.contacts, state.rates, now(), sender);
      else state = { ...state, sender };
    }
    return state;
  }

  function matchesSender(contact) {
    return !!senderIdentity && state.sender?.identity === senderIdentity && contact?.senderGeneration === state.sender?.generation;
  }

  function encryptPhone(uid, address, phone) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(associatedData(uid, address));
    const value = Buffer.concat([cipher.update(phone, 'utf8'), cipher.final()]).toString('hex');
    return { iv: iv.toString('hex'), value, tag: cipher.getAuthTag().toString('hex') };
  }

  function decryptPhone(uid, { address, phone }) {
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(phone.iv, 'hex'));
    cipher.setAAD(associatedData(uid, address));
    cipher.setAuthTag(Buffer.from(phone.tag, 'hex'));
    const value = Buffer.concat([cipher.update(Buffer.from(phone.value, 'hex')), cipher.final()]).toString('utf8');
    if (!matches(PHONE, value) || addressOf(value) !== address) throw new Error('Invalid Buddy WhatsApp contact');
    return value;
  }

  function commit(contacts, rates, at, sender = state?.sender) {
    const currentContacts = new Map([...contacts].filter(([, contact]) => !contact.pending || contact.pending.expiresAt > at));
    const currentRates = new Map();
    for (const [key, times] of rates) {
      const active = recent(times, at);
      if (active.length) currentRates.set(key, active);
    }
    const next = withIndexes(currentContacts, currentRates, sender);
    atomicWrite(file, JSON.stringify({ version: 1, contacts: [...currentContacts], rates: [...currentRates], ...(sender ? { sender } : {}) }), 0o600);
    state = next;
  }

  function updateContact(uid, contact, at, { trackOptOut = false } = {}) {
    const previous = store();
    const contacts = new Map(previous.contacts);
    if (contact) contacts.set(uid, contact);
    else if (!contacts.delete(uid)) return false;
    commit(contacts, previous.rates, at);
    const wasActive = !!previous.contacts.get(uid)?.preference;
    if (contact?.preference || wasActive || trackOptOut) changed(uid, { preserveAttempts: !!contact?.preference });
    if (trackOptOut && wasActive && !contact?.preference) observeOptOut(uid);
    return true;
  }

  function revoke(uid, at) {
    updateContact(uid, null, at, { trackOptOut: true });
    verificationRequests.cancel(uid);
  }

  function activeUser(uid) {
    if (!matches(UID, uid)) return false;
    const user = userById(uid);
    return !!user && !user.disabled;
  }

  function authenticatedOwner(req, res, expectedUid) {
    res.setHeader?.('Cache-Control', 'no-store');
    const uid = readSession(req)?.id;
    if (!activeUser(uid) || (expectedUid && uid !== expectedUid)) {
      json(res, 401, { error: 'not signed in' });
      return null;
    }
    return uid;
  }

  function owner(req, res, expectedUid) {
    const uid = authenticatedOwner(req, res, expectedUid);
    if (!uid) return null;
    if (!enabled(uid)) {
      json(res, 404, { code: UNAVAILABLE });
      return null;
    }
    return uid;
  }

  function reportError(area = 'store') {
    try { onError(area); } catch { /* Diagnostics must not change a consent decision. */ }
  }

  function changed(uid, options) {
    try { void Promise.resolve(onChange(uid, options)).catch(() => reportError('invalidate')); }
    catch { reportError('invalidate'); }
  }

  function observeOptOut(uid) {
    try { void Promise.resolve(onOptOut(uid)).catch(() => reportError('metrics')); }
    catch { reportError('metrics'); }
  }

  function unavailable(res) {
    reportError();
    return json(res, 503, { code: UNAVAILABLE });
  }

  function canRevoke(uid) {
    if (!activeUser(uid)) return false;
    try {
      const contact = store().contacts.get(uid);
      return validEpoch(contact?.verifiedAt) || (contact?.pending?.expiresAt ?? 0) > now();
    } catch { reportError(); return false; }
  }

  function contactStatus(uid, contact, at) {
    if (!matchesSender(contact)) return contact && (validEpoch(contact.verifiedAt) || contact.pending?.expiresAt > at)
      ? { ...OFF, reverificationRequired: true } : OFF;
    if (contact?.pending && contact.pending.expiresAt > at) return { ...OFF, verificationPending: true };
    if (!validEpoch(contact?.verifiedAt)) return OFF;
    return {
      cadence: contact.preference?.cadence ?? 'off',
      timeZone: contact.preference?.timeZone ?? null,
      verified: true,
      phoneMasked: '•••• ' + decryptPhone(uid, contact).slice(-4),
      verificationPending: false,
    };
  }

  function destinationFor(uid, { forReceipt = false } = {}) {
    if (!activeUser(uid) || (!forReceipt && !enabled(uid))) return null;
    try {
      const contact = store().contacts.get(uid);
      if (!contact?.preference || (!forReceipt && !matchesSender(contact))) return null;
      const { cadence, timeZone, since } = contact.preference;
      const to = decryptPhone(uid, contact);
      // Each confirmation encrypts the phone with its own random IV. Settings changes keep that proof intact.
      const receiptGeneration = mac('receipt-generation', uid, contact.address, contact.phone.iv).digest('hex');
      return { to, cadence, timeZone, since: { ...since }, receiptGeneration };
    } catch (error) {
      if (forReceipt) throw error;
      reportError();
      return null;
    }
  }

  function acceptVerification({ from, code } = {}) {
    if (!matches(PHONE, from) || !matches(CODE, code)) return false;
    try {
      const at = now();
      const address = addressOf(from);
      const previous = store();
      const uid = previous.pending.get(codeDigest(address, code));
      if (!activeUser(uid) || !enabled(uid)) return false;
      const contact = previous.contacts.get(uid);
      if (!matchesSender(contact) || contact.pending.expiresAt <= at) return false;
      const linkedUid = previous.verified.get(address);
      if (linkedUid && matchesSender(previous.contacts.get(linkedUid))) {
        // Consume a valid duplicate attempt without exposing another profile's existence.
        updateContact(uid, null, at);
        return false;
      }
      const contacts = new Map(previous.contacts);
      if (linkedUid) contacts.delete(linkedUid);
      contacts.set(uid, {
        address, senderGeneration: contact.senderGeneration, authorizedAt: contact.authorizedAt, verifiedAt: at, pending: null, preference: null,
        phone: encryptPhone(uid, address, from),
      });
      commit(contacts, previous.rates, at);
      return true;
    } catch {
      reportError();
      throw new Error('Buddy WhatsApp contact persistence unavailable');
    }
  }

  function optOut(from, { at = now() } = {}) {
    if (!matches(PHONE, from) || !validEpoch(at)) return false;
    try {
      const address = addressOf(from);
      const previous = store();
      const receivedAt = now();
      const cutoff = Math.min(at, receivedAt);
      const contacts = new Map(previous.contacts);
      const removed = [];
      for (const [uid, contact] of contacts) {
        if (contact.address !== address) continue;
        // Older records may have moved authorizedAt forward on a preference edit.
        const enrolledAt = Math.min(contact.authorizedAt, contact.verifiedAt ?? contact.authorizedAt);
        // WhatsApp event timestamps have second precision. A later signup in a newer second
        // stays valid, even if an old opt-out arrives again after that signup.
        if (Math.floor(enrolledAt / 1000) * 1000 > cutoff) continue;
        contacts.delete(uid);
        removed.push([uid, !!contact.preference]);
      }
      if (contacts.size === previous.contacts.size) return false;
      commit(contacts, previous.rates, receivedAt);
      for (const [uid, hadPreference] of removed) {
        verificationRequests.cancel(uid);
        changed(uid);
        if (hadPreference) observeOptOut(uid);
      }
      return true;
    } catch {
      reportError();
      throw new Error('Buddy WhatsApp contact persistence unavailable');
    }
  }

  function removeUser(uid) {
    try {
      const previous = store();
      const contacts = new Map(previous.contacts);
      const rates = new Map(previous.rates);
      const removed = contacts.delete(uid);
      const removedRate = rates.delete('account:' + uid);
      if (removed || removedRate) {
        commit(contacts, rates, now());
        if (previous.contacts.get(uid)?.preference) changed(uid);
      }
      verificationRequests.cancel(uid);
    } catch {
      reportError();
      throw new Error('Buddy WhatsApp contact persistence unavailable');
    }
  }

  const routes = {
    'GET /api/buddy/progress/whatsapp': (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      try { return json(res, 200, contactStatus(uid, store().contacts.get(uid), now())); }
      catch { return unavailable(res); }
    },
    'PUT /api/buddy/progress/whatsapp': async (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      const settings = preferencesFrom(await readBody(req, { limit: 1024 }));
      if (!owner(req, res, uid)) return;
      if (!settings) return json(res, 400, { code: SCOPE + '-preference-invalid' });
      try {
        const at = now();
        if (settings.cadence === 'off') {
          revoke(uid, at);
          return json(res, 200, OFF);
        }
        const contact = store().contacts.get(uid);
        if (!matchesSender(contact) || !validEpoch(contact?.verifiedAt)) return json(res, 409, { code: SCOPE + '-verification-required' });
        const since = Object.fromEntries(PERIODS.map(period => [
          period, covers(settings.cadence, period) ? contact.preference?.since[period] ?? at : null,
        ]));
        const preference = { ...settings, since };
        const next = { ...contact, preference };
        const response = contactStatus(uid, next, at);
        if (JSON.stringify(preference) !== JSON.stringify(contact.preference)) updateContact(uid, next, at);
        return json(res, 200, response);
      } catch { return unavailable(res); }
    },
    'DELETE /api/buddy/progress/whatsapp': (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      try {
        revoke(uid, now());
        return json(res, 200, OFF);
      } catch { return unavailable(res); }
    },
    'DELETE /api/buddy/progress/whatsapp/subscription': (req, res) => {
      const uid = authenticatedOwner(req, res);
      if (!uid) return;
      try {
        revoke(uid, now());
        return json(res, 200, { ok: true });
      } catch { return unavailable(res); }
    },
    'POST /api/buddy/progress/whatsapp/verify/request': async (req, res) => {
      const uid = owner(req, res);
      if (!uid) return;
      const finish = verificationRequests.begin(uid);
      let body, current;
      try { body = await readBody(req, { limit: 256 }); }
      finally { current = finish(); }
      if (!owner(req, res, uid)) return;
      if (!current) return json(res, 409, { code: SCOPE + '-verification-required' });
      if (!isObject(body) || Object.keys(body).length !== 1 || !matches(PHONE, body.phone) || body.phone === businessNumber) {
        return json(res, 400, { code: SCOPE + '-request-invalid' });
      }
      try {
        const at = now();
        const previous = store();
        if (!senderIdentity) return unavailable(res, 'configuration');
        const previousContact = previous.contacts.get(uid);
        if (matchesSender(previousContact) && validEpoch(previousContact.verifiedAt)) {
          return json(res, 409, { code: SCOPE + '-already-verified' });
        }
        const address = addressOf(body.phone);
        const keys = ['account:' + uid, 'number:' + address];
        const nextAllowedAt = Math.max(...keys.map(key => retryAt(previous.rates.get(key), at)));
        if (nextAllowedAt > at) {
          res.setHeader?.('Retry-After', Math.ceil((nextAllowedAt - at) / 1000));
          return json(res, 429, { code: 'rate-limited' });
        }
        const code = randomBytes(16).toString('base64url');
        const expiresAt = at + CODE_TTL;
        const contact = {
          address, senderGeneration: previous.sender.generation, authorizedAt: at, verifiedAt: null, phone: null,
          pending: { digest: codeDigest(address, code), expiresAt }, preference: null,
        };
        const contacts = new Map(previous.contacts).set(uid, contact);
        const rates = new Map(previous.rates);
        for (const key of keys) rates.set(key, [...recent(rates.get(key), at), at]);
        commit(contacts, rates, at);
        const url = 'https://wa.me/' + businessNumber.slice(1) + '?text=' + encodeURIComponent('BUDBOOST ' + code);
        return json(res, 202, { ...contactStatus(uid, contact, at), challenge: { url, expiresAt } });
      } catch { return unavailable(res); }
    },
  };

  if (senderIdentity) {
    try { store(); } catch { reportError(); }
  }
  return { routes, destinationFor, canRevoke, acceptVerification, optOut, removeUser };
}
