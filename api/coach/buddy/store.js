import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { projectActivity, pruneActivity } from './activity.js';
import { pruneCreditAudit, settleCreditRequest } from './credit-audit.js';

export const REQUEST_AGE_MS = 24 * 60 * 60 * 1000;
export const RESERVATION_MS = 30 * 1000;

export class BuddyStorageError extends Error {
  constructor(cause) {
    super('Buddy storage unavailable', { cause });
  }
}

const empty = () => ({ v: 1, plan: 'none', expiresAt: null, credits: 0, spentCredits: 0, consent: null, history: [], requests: [] });

export function createBuddyStore({ dir, secret, now = Date.now }) {
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('Buddy server secret missing');
  const key = deriveKey('budboost-buddy:' + secret);
  const fileOf = uid => path.join(dir, createHash('sha256').update(uid).digest('hex') + '.enc');
  const aadOf = uid => 'buddy:' + uid;

  // Transactions are synchronous within the API process. Like the account database, the
  // mounted data directory belongs to a single API writer.
  function write(uid, state) {
    try {
      const at = now();
      pruneActivity(state, at);
      pruneCreditAudit(state, at);
      if (fs.mkdirSync(dir, { recursive: true, mode: 0o700 })) syncDir(path.dirname(dir));
      atomicWrite(fileOf(uid), seal(key, JSON.stringify(state), aadOf(uid)), 0o600);
    } catch (cause) {
      throw new BuddyStorageError(cause);
    }
  }

  function decode(uid, encrypted) {
    const plain = open(key, encrypted, aadOf(uid));
    if (plain == null) throw new Error('could not open Buddy record');
    const state = JSON.parse(plain);
    if (state?.v !== 1) throw new Error('unsupported Buddy record');
    return state;
  }

  function readPersisted(uid) {
    try {
      return decode(uid, fs.readFileSync(fileOf(uid), 'utf8'));
    } catch (cause) {
      if (cause.code === 'ENOENT') return empty();
      throw new BuddyStorageError(cause);
    }
  }

  async function readSnapshot(uid) {
    try {
      return decode(uid, await fs.promises.readFile(fileOf(uid), 'utf8'));
    } catch (cause) {
      if (cause.code === 'ENOENT') return empty();
      throw new BuddyStorageError(cause);
    }
  }

  async function readActivity(uid, at = now()) {
    return projectActivity(await readSnapshot(uid), at);
  }

  function read(uid) {
    const state = readPersisted(uid);
    const time = now();
    let changed = false;
    // A process that stops after reserving a credit leaves no reply to charge for. Keep the
    // terminal request ID around so retries learn the outcome without launching work again.
    for (const request of state.requests) {
      if (request.status === 'pending' && time - request.createdAt >= RESERVATION_MS) {
        settleCreditRequest(state, request, 'interrupted', time);
        changed = true;
      }
    }
    const recent = state.requests.filter(request => request.status === 'pending' ||
      Math.max(request.createdAt + REQUEST_AGE_MS, request.validUntil) > time);
    if (recent.length !== state.requests.length) {
      state.requests = recent;
      changed = true;
    }
    if (changed) write(uid, state);
    return state;
  }

  function removeUser(uid) {
    const file = fileOf(uid);
    let failure;
    for (const candidate of [file, file + '.tmp']) {
      try { fs.rmSync(candidate, { force: true }); }
      catch (cause) { failure ??= cause; }
    }
    syncDir(dir);
    if (failure) throw new BuddyStorageError(failure);
  }

  return { read, readPersisted, readSnapshot, readActivity, write, removeUser };
}
