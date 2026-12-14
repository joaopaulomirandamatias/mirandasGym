import fs from 'node:fs';
import { atomicWrite } from './durable.js';

export const validAccountUid = uid => typeof uid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(uid);

function readPending(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw new Error('Could not read account-deletions.json. Refusing to start.');
  }
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error('Invalid account-deletions.json. Refusing to start.'); }
  if (!data || Object.keys(data).length !== 1 || !Array.isArray(data.pending) || !data.pending.every(validAccountUid)) {
    throw new Error('Invalid account-deletions.json. Refusing to start.');
  }
  return new Set(data.pending);
}

/** Protect confirmed deletions when db.json falls back to a previous local copy. */
export function createAccountDeletions(file) {
  let pending = readPending(file);
  function save(next) {
    atomicWrite(file, JSON.stringify({ pending: [...next] }), 0o600);
    pending = next;
  }
  function addMany(uids) {
    const ids = Array.isArray(uids) ? [...uids] : null;
    if (!ids?.every(validAccountUid)) throw new Error('Invalid account deletion ID.');
    const next = new Set([...pending, ...ids]);
    if (next.size !== pending.size) save(next);
  }
  return {
    list: () => [...pending],
    add: uid => addMany([uid]),
    addMany,
    finish(uid) {
      if (!pending.has(uid)) return;
      const next = new Set(pending);
      next.delete(uid);
      save(next);
    },
  };
}
