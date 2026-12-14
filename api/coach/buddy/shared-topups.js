import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir, syncFile } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { createSettlementProofs, cycleIdentity } from './sponsor-store.js';
import { BuddyStorageError, RESERVATION_MS } from './store.js';

function binding({ source, scopeId, ownerId }) {
  return JSON.stringify(['buddy-shared-topups', source, scopeId, ownerId]);
}

const lotRemaining = lot => lot.active ? Math.max(0, lot.credits - lot.spent) : 0;
const cycleKey = ({ ownerId, startsAt }) => JSON.stringify([ownerId, startsAt]);
const sameReceipt = (receipt, hold, scope) => receipt?.requestId === hold.requestId &&
  receipt.ownerId === hold.cycleOwnerId && receipt.startsAt === hold.startsAt &&
  receipt.extra?.orderId === hold.orderId && receipt.extra?.scope &&
  binding(receipt.extra.scope) === binding(scope);

export function createSharedTopupStore({ dir, secret, now, readReceipt }) {
  const key = deriveKey('budboost-buddy-shared-topups:' + secret);
  const proofs = createSettlementProofs(secret, sponsor =>
    [binding(sponsor.extra.scope), sponsor.extra.orderId, ...cycleIdentity(sponsor)]);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const ownerDir = uid => path.join(dir, hash(uid));
  const location = scope => path.join(ownerDir(scope.ownerId), hash(binding(scope)) + '.enc');
  const memberKey = (scope, uid) => createHmac('sha256', secret).update(JSON.stringify([binding(scope), uid])).digest('base64url');
  const receiptRoot = path.join(path.dirname(dir), 'shared-topup-receipts');
  const receiptOwnerDir = uid => path.join(receiptRoot, createHmac('sha256', key).update(uid).digest('hex'));
  const receiptDir = scope => path.join(receiptOwnerDir(scope.ownerId), hash(binding(scope)));
  const receiptName = (scope, hold) => createHmac('sha256', key)
    .update(JSON.stringify([binding(scope), hold.cycleOwnerId, hold.startsAt, hold.orderId, hold.uid, hold.requestId]))
    .digest('hex') + '.enc';

  function readProof(file, name) {
    try {
      const proof = open(key, fs.readFileSync(file, 'utf8'), name);
      if (!proof) throw new Error('invalid shared Buddy settlement proof');
      return proof;
    } catch (cause) {
      if (cause.code === 'ENOENT') return null;
      throw new BuddyStorageError(cause);
    }
  }

  function preserveReceipt(sponsor, uid, requestId) {
    const { scope, orderId } = sponsor.extra;
    const folder = receiptDir(scope);
    const name = receiptName(scope, { cycleOwnerId: sponsor.ownerId, startsAt: sponsor.startsAt, orderId, uid, requestId });
    const file = path.join(folder, name);
    const { proofKey } = proofs.reserve(sponsor, uid, requestId, now());
    try {
      if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) {
        syncDir(receiptOwnerDir(scope.ownerId));
        syncDir(receiptRoot);
        syncDir(path.dirname(dir));
      }
      atomicWrite(file, seal(key, proofKey, name), 0o600);
    } catch (cause) {
      // A rename can fail after the encrypted proof reached the staging file.
      try {
        if (readProof(file + '.tmp', name) === proofKey) {
          syncFile(file + '.tmp');
          syncDir(folder);
          return;
        }
      } catch { /* keep the original storage error */ }
      throw new BuddyStorageError(cause);
    }
  }

  function preservedReceipt(scope, hold) {
    const name = receiptName(scope, hold);
    const file = path.join(receiptDir(scope), name);
    const proof = readProof(file, name) ?? readProof(file + '.tmp', name);
    // Older reservations predate the per-grant proof; their filename still binds the exact hold.
    return !hold.proofKey || hold.proofKey === proof ? proof : null;
  }

  function pruneReceipts(scope, state) {
    if (!state.settlements) return;
    const folder = receiptDir(scope);
    try {
      const files = fs.readdirSync(folder);
      const retained = new Set(state.holds.map(hold => receiptName(scope, hold)));
      let removed = false;
      for (const file of files) {
        const name = file.replace(/\.tmp$/, '');
        if (!/^[a-f0-9]{64}\.enc$/.test(name) || retained.has(name)) continue;
        const location = path.join(folder, file);
        const proof = readProof(location, name);
        if (proof && state.settlements[proof]?.status === 'charged') {
          fs.rmSync(location, { force: true });
          removed = true;
        }
      }
      if (removed) syncDir(folder);
    } catch (cause) {
      if (cause.code !== 'ENOENT') console.error('Could not prune shared Buddy settlement proofs');
    }
  }

  function read(scope) {
    try {
      const state = JSON.parse(open(key, fs.readFileSync(location(scope), 'utf8'), binding(scope)));
      if (state?.v !== 1 || !Array.isArray(state.lots) || !Array.isArray(state.holds) ||
          !state.usage || !Number.isSafeInteger(state.revision)) throw new Error('invalid shared Buddy ledger');
      return state;
    } catch (cause) {
      if (cause.code === 'ENOENT') return { v: 1, revision: 0, lots: [], holds: [], usage: {} };
      throw new BuddyStorageError(cause);
    }
  }

  function write(scope, state) {
    state.revision++;
    try {
      if (state.settlements) proofs.prune(state, now());
      if (fs.mkdirSync(ownerDir(scope.ownerId), { recursive: true, mode: 0o700 })) {
        syncDir(dir);
        syncDir(path.dirname(dir));
      }
      atomicWrite(location(scope), seal(key, JSON.stringify(state), binding(scope)), 0o600);
    } catch (cause) { throw new BuddyStorageError(cause); }
    pruneReceipts(scope, state);
  }

  function debit(scope, state, hold) {
    const lot = state.lots.find(candidate => candidate.orderId === hold.orderId);
    const before = lot.spent;
    lot.spent++;
    const period = cycleKey({ ownerId: hold.cycleOwnerId, startsAt: hold.startsAt });
    const members = state.usage[period] || {};
    const id = memberKey(scope, hold.uid);
    state.usage[period] = { ...members, [id]: (members[id] || 0) + 1 };
    return lot.spent - before;
  }

  // An answer and its receipt commit together in the account. Before removing a hold,
  // check the receipt both after expiry and when refunding the lot, even before expiry.
  function reconcile(scope, state, orderId) {
    const time = now();
    const retained = [];
    for (const hold of state.holds) {
      if (hold.until > time && hold.orderId !== orderId) {
        retained.push(hold);
        continue;
      }
      const archivedProof = preservedReceipt(scope, hold);
      const receipt = archivedProof ? null : readReceipt(hold.uid);
      const charged = archivedProof || (sameReceipt(receipt, hold, scope) && proofs.owns(hold, receipt));
      const credits = charged ? debit(scope, state, hold) : 0;
      const provenHold = archivedProof && !hold.proofKey ? { ...hold, proofKey: archivedProof } : hold;
      proofs.finish(state, provenHold, credits, time);
    }
    if (retained.length === state.holds.length) return false;
    state.holds = retained;
    return true;
  }

  function summary(scope, cycle) {
    const state = read(scope);
    if (reconcile(scope, state)) write(scope, state);
    else pruneReceipts(scope, state);
    const byLot = new Map(), pending = new Map();
    for (const hold of state.holds) {
      byLot.set(hold.orderId, (byLot.get(hold.orderId) || 0) + 1);
      if (cycle && hold.cycleOwnerId === cycle.ownerId && hold.startsAt === cycle.startsAt) {
        pending.set(hold.uid, (pending.get(hold.uid) || 0) + 1);
      }
    }
    let available = 0;
    let nextOrderId;
    for (const lot of state.lots) {
      const remaining = Math.max(0, lotRemaining(lot) - (byLot.get(lot.orderId) || 0));
      if (remaining) nextOrderId ??= lot.orderId;
      available += remaining;
    }
    const usage = cycle ? state.usage[cycleKey(cycle)] || {} : {};
    return { available, nextOrderId, usedBy: uid => usage[memberKey(scope, uid)] || 0,
      used: Object.values(usage).reduce((total, credits) => total + credits, 0), pending, revision: state.revision,
      hasLots: state.lots.length > 0, locked: available > 0 || state.holds.length > 0 };
  }

  function setGrant(scope, { orderId, credits, active }, { knownOnly = false } = {}) {
    const state = read(scope);
    const existing = state.lots.find(lot => lot.orderId === orderId);
    if (knownOnly && !existing) return true;
    if (existing && existing.credits !== credits) throw new Error('Buddy shared top-up amount changed');
    const reconciled = reconcile(scope, state, active ? undefined : orderId);
    if (existing?.active === active) {
      if (reconciled) write(scope, state);
      return true;
    }
    if (existing) existing.active = active;
    else state.lots.push({ orderId, credits, active, spent: 0 });
    write(scope, state);
    return true;
  }

  function reserve(sponsor, uid, requestId, audited = false) {
    const { scope, orderId } = sponsor.extra;
    const state = read(scope);
    const reconciled = reconcile(scope, state);
    const time = now();
    const until = time + RESERVATION_MS;
    const proof = audited ? proofs.reserve(sponsor, uid, requestId, time) : null;
    const repeat = proofs.repeat(state, proof, uid, requestId, until);
    if (repeat) {
      if (reconciled || repeat.extended) write(scope, state);
      return repeat.accepted;
    }
    const lot = state.lots.find(candidate => candidate.orderId === orderId);
    if (!lot || lotRemaining(lot) <= state.holds.filter(hold => hold.orderId === orderId).length) {
      if (reconciled) write(scope, state);
      return false;
    }
    state.holds.push({ uid, requestId, orderId, startsAt: sponsor.startsAt,
      cycleOwnerId: sponsor.ownerId, until, ...proof });
    write(scope, state);
    return true;
  }

  const matchingHold = (sponsor, uid, requestId) => hold => hold.uid === uid &&
    sameReceipt({ ...sponsor, requestId }, hold, sponsor.extra.scope) && proofs.owns(hold, sponsor);

  function canSettle(sponsor, uid, requestId) {
    const state = read(sponsor.extra.scope);
    const hold = state.holds.find(matchingHold(sponsor, uid, requestId));
    return !!hold && hold.until > now() && state.lots.some(lot => lot.orderId === hold.orderId && lotRemaining(lot) > 0);
  }

  function settle(sponsor, uid, requestId, charged) {
    const { scope } = sponsor.extra;
    const state = read(scope);
    const index = state.holds.findIndex(matchingHold(sponsor, uid, requestId));
    if (index < 0) return;
    const [hold] = state.holds.splice(index, 1);
    const credits = charged ? debit(scope, state, hold) : 0;
    if (hold.proofKey) proofs.finish(state, hold, credits, now());
    write(scope, state);
  }

  function removeOwner(uid) {
    try {
      fs.rmSync(ownerDir(uid), { recursive: true, force: true });
      fs.rmSync(receiptOwnerDir(uid), { recursive: true, force: true });
      syncDir(dir);
      syncDir(receiptRoot);
    } catch (cause) { throw new BuddyStorageError(cause); }
  }

  const readSettlements = sponsor => proofs.snapshot(read(sponsor.extra.scope), sponsor);
  return { summary, setGrant, reserve, canSettle, settle, preserveReceipt, removeOwner, readSettlements };
}
