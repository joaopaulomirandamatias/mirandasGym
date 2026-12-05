import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite } from '../durable.js';
import { personalSplitId, personalSplitRule, projectPersonalSplit } from './personal-split-reconciliation.js';

// Asaas event IDs may carry an "&<sequence>" suffix.
const EVENT_ID = /^[A-Za-z0-9_&-]{1,200}$/;
const usableMap = data => data && typeof data === 'object' && !Array.isArray(data);
const own = (data, key) => Object.hasOwn(data, key) ? data[key] : null;

// Use one store instance per file on the API's single-writer volume. Authenticate the
// event and resolve its contract on the server before invoking reconcile.
export function createPersonalSplitStore(file) {
  const inFlight = new Map();
  let stored;

  const read = () => {
    if (stored) return stored;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.v !== 1 || !usableMap(saved.charges) || !usableMap(saved.events)) throw new Error('Invalid Personal split ledger.');
      stored = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      stored = { v: 1, charges: {}, events: {} };
    }
    return stored;
  };

  function getCharge(paymentId, reference) {
    if (!personalSplitId(paymentId) || !personalSplitId(reference)) return null;
    const charge = own(read().charges, paymentId);
    return charge?.reference === reference ? structuredClone(charge) : null;
  }

  const chargesOf = reference => personalSplitId(reference)
    ? structuredClone(Object.values(read().charges).filter(charge => charge.reference === reference))
    : [];
  const referenceOf = paymentId => personalSplitId(paymentId) ? own(read().charges, paymentId)?.reference ?? null : null;
  const hasEvent = (eventId, paymentId, reference) => {
    const event = typeof eventId === 'string' && EVENT_ID.test(eventId) ? own(read().events, eventId) : null;
    return !!event && event.paymentId === paymentId && event.reference === reference;
  };

  async function reconcile({ eventId, paymentId, contract, loadPayment }) {
    if (typeof eventId !== 'string' || !EVENT_ID.test(eventId) || !personalSplitId(paymentId) ||
        !personalSplitId(contract?.reference) || !personalSplitId(contract.subscriptionId) || typeof loadPayment !== 'function') {
      throw new TypeError('Invalid Personal split reconciliation request.');
    }
    // Keep the verified commercial terms stable even while the upstream read is in flight.
    const terms = { ...contract };
    const rule = personalSplitRule(terms);

    function repeat(state) {
      const event = own(state.events, eventId);
      if (!event) return null;
      if (event.paymentId !== paymentId || event.reference !== terms.reference) throw new TypeError('Personal split event belongs to another charge.');
      return { duplicate: true, charge: getCharge(paymentId, terms.reference) };
    }

    // Serialize the authoritative lookup and the commit, not just writes. A later trigger
    // cannot fetch a newer snapshot and then be overwritten by an older read in flight.
    const previous = inFlight.get(paymentId);
    const process = async () => {
      const before = read();
      const saved = own(before.charges, paymentId);
      if (saved && (saved.reference !== terms.reference || saved.subscriptionId !== terms.subscriptionId ||
          saved.issuerWalletId !== terms.issuerWalletId.toLowerCase() || !isDeepStrictEqual(saved.rule, rule))) {
        throw new TypeError('Personal split terms differ from the recorded charge.');
      }
      const alreadyProcessed = repeat(before);
      if (alreadyProcessed) return alreadyProcessed;
      const payment = await loadPayment(paymentId);
      if (payment?.id !== paymentId) throw new TypeError('Asaas returned a different payment.');
      const charge = projectPersonalSplit(terms, payment);

      // Another charge could have completed during that lookup. Check the latest state before
      // recording the event and replacing this charge's projection in one durable write.
      const current = read();
      const parallelDuplicate = repeat(current);
      if (parallelDuplicate) return parallelDuplicate;
      const next = {
        v: 1,
        charges: { ...current.charges, [paymentId]: charge },
        events: { ...current.events, [eventId]: { paymentId, reference: terms.reference } },
      };
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      atomicWrite(file, JSON.stringify(next), 0o600);
      stored = next;
      return { duplicate: false, charge: structuredClone(charge) };
    };

    const processing = previous ? previous.catch(() => {}).then(process) : Promise.resolve().then(process);
    inFlight.set(paymentId, processing);
    try { return await processing; }
    finally { if (inFlight.get(paymentId) === processing) inFlight.delete(paymentId); }
  }

  return { getCharge, chargesOf, referenceOf, hasEvent, reconcile };
}
