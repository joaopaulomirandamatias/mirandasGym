import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { BuddyStorageError, RESERVATION_MS } from './store.js';

const matches = (a, b) => a?.ownerId === b.ownerId && a.startsAt === b.startsAt && a.requestId === b.requestId;

export function createSponsorStore({ dir, secret, now, readReceipt }) {
  const key = deriveKey('budboost-buddy-sponsor:' + secret);
  const ownerDir = uid => path.join(dir, createHash('sha256').update(uid).digest('hex'));
  const location = cycle => path.join(ownerDir(cycle.ownerId), cycle.startsAt + '.enc');
  const binding = cycle => `buddy-sponsor:${cycle.ownerId}:${cycle.startsAt}`;

  function read(cycle) {
    try {
      const box = fs.readFileSync(location(cycle), 'utf8');
      const state = JSON.parse(open(key, box, binding(cycle)));
      if (state?.v !== 1 || !Number.isSafeInteger(state.used) || state.used < 0 || !Array.isArray(state.holds)) {
        throw new Error('invalid sponsor ledger');
      }
      return state;
    } catch (cause) {
      if (cause.code === 'ENOENT') return { v: 1, used: 0, holds: [] };
      throw new BuddyStorageError(cause);
    }
  }

  function write(cycle, state) {
    try {
      const folder = ownerDir(cycle.ownerId);
      if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) {
        syncDir(dir);
        syncDir(path.dirname(dir));
      }
      atomicWrite(location(cycle), seal(key, JSON.stringify(state), binding(cycle)), 0o600);
    } catch (cause) { throw new BuddyStorageError(cause); }
  }

  // A successful response and its receipt are committed in the student's own record. If the
  // process stops before it updates this ledger, an expired hold checks the receipt before it
  // lets anyone else spend that credit. A failed reply leaves no receipt to charge for.
  function reconcile(cycle, state) {
    const time = now();
    const expired = state.holds.filter(hold => hold.until <= time);
    if (!expired.length) return false;
    for (const hold of expired) {
      if (matches(readReceipt(hold.uid), { ...cycle, requestId: hold.requestId })) state.used++;
    }
    state.holds = state.holds.filter(hold => hold.until > time);
    return true;
  }

  const available = (cycle, state) => Math.max(0, cycle.buddyCredits - state.used - state.holds.length);

  function balance(cycle) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return { limit: cycle.buddyCredits, used: state.used, available: available(cycle, state), expiresAt: cycle.expiresAt };
  }

  function reserve(cycle, uid, requestId) {
    const state = read(cycle);
    const changed = reconcile(cycle, state);
    if (!available(cycle, state)) {
      if (changed) write(cycle, state);
      return false;
    }
    state.holds.push({ uid, requestId, until: now() + RESERVATION_MS });
    write(cycle, state);
    return true;
  }

  function settle(cycle, uid, requestId, charged) {
    const state = read(cycle);
    const index = state.holds.findIndex(hold => hold.uid === uid && hold.requestId === requestId);
    if (index < 0) return;
    state.holds.splice(index, 1);
    if (charged) state.used++;
    write(cycle, state);
  }

  function removeOwner(uid) {
    try {
      fs.rmSync(ownerDir(uid), { recursive: true, force: true });
      syncDir(dir);
    } catch (cause) { throw new BuddyStorageError(cause); }
  }

  return { balance, reserve, settle, removeOwner };
}
