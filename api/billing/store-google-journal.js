import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../durable.js';
import { deriveKey, open, seal } from '../integrations/crypto.js';

const MAX_NOTICES = 2000;

export function createGooglePurchaseJournal({ file, secret, packageName }) {
  const key = deriveKey('budboost-play-checkout:' + secret);
  const aad = `budboost-play-checkout:v1:${packageName}`;
  let cached;

  function read() {
    if (cached) return cached;
    try {
      const decoded = JSON.parse(open(key, fs.readFileSync(file, 'utf8'), aad));
      if (decoded?.v !== 1 || !Array.isArray(decoded.purchases) || !Array.isArray(decoded.notices)) throw new Error();
      cached = decoded;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Google Play purchase journal unavailable');
      cached = { v: 1, purchases: [], notices: [] };
    }
    return cached;
  }

  function write(change) {
    const next = structuredClone(read());
    const result = change(next);
    const folder = path.dirname(file);
    if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) syncDir(path.dirname(folder));
    atomicWrite(file, seal(key, JSON.stringify(next), aad), 0o600);
    cached = next;
    return result;
  }

  const byToken = tokenKey => read().purchases.find(row => row.tokenKey === tokenKey);
  const byOrder = orderKey => orderKey && read().purchases.find(row => row.orderKey === orderKey);
  const pending = () => read().purchases.filter(row => row.status === 'pending' || row.status === 'settling' ||
    row.revocationPending || (row.cancellationPending && row.token));
  const noticeSeen = noticeId => read().notices.includes(noticeId);
  const remember = noticeId => write(state => { state.notices = [...state.notices, noticeId].slice(-MAX_NOTICES); });
  const hasAttributedPurchase = () => read().purchases.some(row => row.credits && row.userId &&
    (row.status === 'pending' || row.status === 'settling' || row.status === 'granted' || row.revocationPending));
  function voidedProgress() {
    const cursor = read().voidedProgress;
    if (cursor === undefined) return { through: null, gapUntil: null };
    if (!Number.isSafeInteger(cursor?.through) || cursor.through <= 0 ||
        (cursor.gapUntil !== null && (!Number.isSafeInteger(cursor.gapUntil) || cursor.gapUntil <= 0 || cursor.gapUntil > cursor.through))) {
      throw new Error('Google Play voided purchases checkpoint unavailable');
    }
    return cursor;
  }
  const saveVoidedProgress = cursor => write(state => { state.voidedProgress = cursor; });
  const save = row => write(state => {
    const index = state.purchases.findIndex(item => item.tokenKey === row.tokenKey);
    if (index < 0) state.purchases.push(row);
    else state.purchases[index] = row;
    return row;
  });

  function removeUser(uid) {
    if (!read().purchases.some(row => row.userId === uid)) return;
    write(state => {
      state.purchases = state.purchases.map(row => row.userId === uid
        ? { tokenKey: row.tokenKey, orderKey: row.orderKey, status: 'revoked' } : row);
    });
  }

  return { byToken, byOrder, pending, noticeSeen, remember, hasAttributedPurchase, voidedProgress, saveVoidedProgress, save, removeUser };
}
