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
function debit(state, uid) {
  state.used++;
  state.memberUsed = { ...state.memberUsed, [uid]: usedBy(state, uid) + 1 };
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
      if (matches(readReceipt(hold.uid), { ...cycle, requestId: hold.requestId })) debit(state, hold.uid);
    }
    state.holds = state.holds.filter(hold => hold.until > time);
    touch(state);
    return true;
  }

  const available = (cycle, state) => Math.max(0, cycle.buddyCredits - state.used - state.holds.length);
  const sum = values => [...values].reduce((total, value) => total + value, 0);
  const ownerOf = cycle => cycle.ownerUid || cycle.ownerId;
  const used = (state, uid, extra) => usedBy(state, uid) + (extra?.usedBy(uid) || 0);
  const pending = (state, uid, extra) => heldBy(state, uid) + (extra?.pending.get(uid) || 0);
  const extraAvailable = (extra, uid) => extra?.eligible(uid) ? extra.available : 0;
  const totals = (cycle, state, extra) => {
    const avulso = extraAvailable(extra, ownerOf(cycle));
    const extraUsed = extra?.used || 0;
    const extraPending = extra ? sum(extra.pending.values()) : 0;
    return { limit: cycle.buddyCredits + avulso + extraUsed + extraPending, used: state.used + extraUsed,
      available: available(cycle, state) + avulso, expiresAt: cycle.expiresAt,
      ...(extra?.hasLots ? { monthlyCredits: available(cycle, state), extraCredits: avulso } : {}) };
  };
  const allocationOf = (state, uid, links) => state.allocations?.find(item => item.uid === uid && links.get(uid) === item.grantId);
  const afterUse = (state, limit, uid, extra) => Math.max(0, limit - used(state, uid, extra) - pending(state, uid, extra));

  function breakdown(cycle, state, uid, links, extra) {
    let monthlyCredits = available(cycle, state);
    let extraCredits = extraAvailable(extra, uid);
    if (!state.allocations || !links) return { monthlyCredits, extraCredits, credits: monthlyCredits + extraCredits };
    const reservedByOther = state.allocations.filter(item => item.uid !== uid && links.get(item.uid) === item.grantId)
      .map(item => [item.uid, afterUse(state, item.limit, item.uid, extra)]);
    const remaining = monthlyCredits + extraCredits;
    const credits = uid === ownerOf(cycle)
      ? Math.max(0, remaining - sum(reservedByOther.map(([, amount]) => amount)))
      : Math.min(remaining, afterUse(state, allocationOf(state, uid, links)?.limit || 0, uid, extra));
    // Leave enough monthly credits for members whose quota cannot use sandbox top-ups.
    if (extraCredits) monthlyCredits = Math.max(0, monthlyCredits -
      sum(reservedByOther.filter(([member]) => !extra.eligible(member)).map(([, amount]) => amount)));
    monthlyCredits = Math.min(credits, monthlyCredits);
    extraCredits = Math.min(credits - monthlyCredits, extraCredits);
    return { monthlyCredits, extraCredits, credits: monthlyCredits + extraCredits };
  }

  function balance(cycle, extra) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return totals(cycle, state, extra);
  }

  function memberBalances(cycle, uid, links, extra) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return breakdown(cycle, state, uid, links, extra);
  }

  function reserve(cycle, uid, requestId, links, extra) {
    const state = read(cycle);
    const changed = reconcile(cycle, state);
    if (!breakdown(cycle, state, uid, links, extra).monthlyCredits) {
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
    if (charged) debit(state, uid);
    touch(state);
    write(cycle, state);
  }

  function allocationSnapshot(cycle, state, links, extra) {
    return {
      ...totals(cycle, state, extra),
      revision: state.revision || 0,
      ownerAvailable: cycle.ownerIsMember === false ? 0 : breakdown(cycle, state, ownerOf(cycle), links, extra).credits,
      managed: !!state.allocations,
      students: Array.from(links, ([uid]) => {
        const charged = used(state, uid, extra);
        const held = pending(state, uid, extra);
        const limit = state.allocations ? Math.max(charged + held, allocationOf(state, uid, links)?.limit || 0) : null;
        return { uid, limit, used: charged, pending: held, available: breakdown(cycle, state, uid, links, extra).credits };
      })
    };
  }

  function allocations(cycle, links, extra) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    return allocationSnapshot(cycle, state, links, extra);
  }

  function setAllocations(cycle, links, expected, updates, extra) {
    const state = read(cycle);
    if (reconcile(cycle, state)) write(cycle, state);
    const current = allocationSnapshot(cycle, state, links, extra);
    if (expected !== current.revision) return { code: 'allocations-changed', current };
    const next = [];
    for (const [uid, limit] of updates) {
      const minimum = used(state, uid, extra) + pending(state, uid, extra);
      if (limit < minimum) return { code: 'allocation-below-use', current };
      if (limit > minimum) next.push({ uid, grantId: links.get(uid), limit });
    }
    const assigned = next.map(item => [item.uid, afterUse(state, item.limit, item.uid, extra)]);
    const monthlyOnly = extra ? sum(assigned.filter(([uid]) => !extra.eligible(uid)).map(([, amount]) => amount)) : 0;
    if (sum(assigned.map(([, amount]) => amount)) > current.available || monthlyOnly > available(cycle, state)) {
      return { code: 'allocation-over-budget', current };
    }
    state.allocations = next;
    touch(state);
    write(cycle, state);
    return { current: allocationSnapshot(cycle, state, links, extra) };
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

  const memberBalance = (...args) => memberBalances(...args).credits;
  return { balance, memberBalance, memberBalances, reserve, settle, allocations, setAllocations, encumbered, removeOwner };
}
