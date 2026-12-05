import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { BuddyStorageError, RESERVATION_MS } from './store.js';

const matches = (a, b) => a?.ownerId === b.ownerId && a.startsAt === b.startsAt && a.requestId === b.requestId && a.kind === b.kind;
const usedBy = (state, uid) => Object.hasOwn(state.memberUsed || {}, uid) ? state.memberUsed[uid] : 0;
const heldBy = (state, uid) => state.holds.filter(hold => hold.uid === uid).length;
const touch = state => { state.revision = (state.revision || 0) + 1; };
function debit(cycle, state, uid) {
  state.used++;
  if (cycle.kind !== 'group') state.memberUsed = { ...state.memberUsed, [uid]: usedBy(state, uid) + 1 };
}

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
      if (matches(readReceipt(hold.uid), { ...cycle, requestId: hold.requestId })) debit(cycle, state, hold.uid);
    }
    state.holds = state.holds.filter(hold => hold.until > time);
    touch(state);
    return true;
  }

  const available = (cycle, state) => Math.max(0, cycle.buddyCredits - state.used - state.holds.length);
  const totals = (cycle, state) => ({ limit: cycle.buddyCredits, used: state.used, available: available(cycle, state), expiresAt: cycle.expiresAt });
  const allocationOf = (state, uid, links) => state.allocations?.find(item => item.uid === uid && links.get(uid) === item.grantId);
  const afterUse = (state, limit, uid) => Math.max(0, limit - usedBy(state, uid) - heldBy(state, uid));

  function memberAvailable(cycle, state, uid, links) {
    const remaining = available(cycle, state);
    if (!state.allocations || !links) return remaining;
    if (uid !== cycle.ownerId) return Math.min(remaining, afterUse(state, allocationOf(state, uid, links)?.limit || 0, uid));
    const reserved = state.allocations.reduce((total, item) => total +
      (links.get(item.uid) === item.grantId ? afterUse(state, item.limit, item.uid) : 0), 0);
    return Math.max(0, remaining - reserved);
  }

  function balance(cycle) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return totals(cycle, state);
  }

  function memberBalance(cycle, uid, links) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return memberAvailable(cycle, state, uid, links);
  }

  function reserve(cycle, uid, requestId, links) {
    const state = read(cycle);
    const changed = reconcile(cycle, state);
    if (!memberAvailable(cycle, state, uid, links)) {
      if (changed) write(cycle, state);
      return false;
    }
    state.holds.push({ uid, requestId, until: now() + RESERVATION_MS });
    touch(state);
    write(cycle, state);
    return true;
  }

  function settle(cycle, uid, requestId, charged) {
    const state = read(cycle);
    const index = state.holds.findIndex(hold => hold.uid === uid && hold.requestId === requestId);
    if (index < 0) return;
    state.holds.splice(index, 1);
    if (charged) debit(cycle, state, uid);
    touch(state);
    write(cycle, state);
  }

  function allocationSnapshot(cycle, state, links) {
    return {
      ...totals(cycle, state),
      revision: state.revision || 0,
      ownerAvailable: memberAvailable(cycle, state, cycle.ownerId, links),
      managed: !!state.allocations,
      students: Array.from(links, ([uid]) => {
        const used = usedBy(state, uid);
        const pending = heldBy(state, uid);
        const limit = state.allocations ? Math.max(used + pending, allocationOf(state, uid, links)?.limit || 0) : null;
        return { uid, limit, used, pending, available: memberAvailable(cycle, state, uid, links) };
      })
    };
  }

  function allocations(cycle, links) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return allocationSnapshot(cycle, state, links);
  }

  function setAllocations(cycle, links, expected, updates) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    const current = allocationSnapshot(cycle, state, links);
    if (expected !== current.revision) return { code: 'allocations-changed', current };
    const next = [];
    for (const [uid, limit] of updates) {
      const minimum = usedBy(state, uid) + heldBy(state, uid);
      if (limit < minimum) return { code: 'allocation-below-use', current };
      if (limit > minimum) next.push({ uid, grantId: links.get(uid), limit });
    }
    const assigned = next.reduce((total, item) => total + afterUse(state, item.limit, item.uid), 0);
    if (assigned > current.available) return { code: 'allocation-over-budget', current };
    state.allocations = next;
    touch(state);
    write(cycle, state);
    return { current: allocationSnapshot(cycle, state, links) };
  }

  function encumbered(cycle) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return state.used + state.holds.length;
  }

  function removeOwner(uid) {
    try {
      fs.rmSync(ownerDir(uid), { recursive: true, force: true });
      syncDir(dir);
    } catch (cause) { throw new BuddyStorageError(cause); }
  }

  return { balance, memberBalance, reserve, settle, allocations, setAllocations, encumbered, removeOwner };
}
