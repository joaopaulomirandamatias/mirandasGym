import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../durable.js';
import { deriveKey, open, seal } from '../integrations/crypto.js';

export const APPLE_FULL_REFUND = 100_000;
export const appleRefundPercentage = decision => decision?.percentage ?? (decision?.revoked ? APPLE_FULL_REFUND : 0);
const MAX_OFFERED_PRODUCTS = 48;
const PRODUCT_KEY = /^[A-Za-z0-9_-]{43}$/;

function validOfferedProducts(keys) {
  return keys === undefined || (Array.isArray(keys) && keys.length <= MAX_OFFERED_PRODUCTS &&
    keys.every(value => typeof value === 'string' && PRODUCT_KEY.test(value)) && new Set(keys).size === keys.length);
}

function validQuotedCredits(credits) {
  return credits === undefined || (Number.isSafeInteger(credits) && credits > 0 && credits <= 100_000);
}

/** The pilot uses the same single API writer as the Buddy wallet. */
export function createApplePurchaseJournal({ file, secret, bundleId }) {
  const key = deriveKey('budboost-apple-checkout:' + secret);
  const aad = `budboost-apple-checkout:v1:${bundleId}`;
  let cached;

  function read() {
    if (cached) return cached;
    try {
      const data = JSON.parse(open(key, fs.readFileSync(file, 'utf8'), aad));
      if (data?.v !== 1 || !Array.isArray(data.accounts) || !Array.isArray(data.purchases) ||
          data.accounts.some(item => !validOfferedProducts(item?.offeredProducts)) ||
          data.purchases.some(item => !validQuotedCredits(item?.quotedCredits))) throw new Error();
      cached = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Apple purchase journal unavailable');
      cached = { v: 1, accounts: [], purchases: [] };
    }
    return cached;
  }

  function write(change) {
    const next = structuredClone(read());
    change(next);
    const folder = path.dirname(file);
    if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) syncDir(path.dirname(folder));
    atomicWrite(file, seal(key, JSON.stringify(next), aad), 0o600);
    cached = next;
  }

  const accountByUser = userId => read().accounts.find(item => item.userId === userId);
  const accountByToken = token => read().accounts.find(item => item.token === token);
  const purchaseKey = transactionId => createHmac('sha256', key).update(JSON.stringify([bundleId, transactionId])).digest('base64url');
  const productKey = (token, productId) => createHmac('sha256', key)
    .update(JSON.stringify([bundleId, 'offered-product', token, productId])).digest('base64url');
  const wasOffered = (account, productId) => account?.offeredProducts?.includes(productKey(account.token, productId));
  const byKey = id => read().purchases.find(item => item.id === id);

  function accountToken(userId, productIds = []) {
    const existing = accountByUser(userId);
    let token = existing?.token;
    if (!token) {
      do { token = randomUUID(); } while (accountByToken(token));
    }
    const previous = existing?.offeredProducts ?? [];
    const offered = [...new Set([...productIds.map(id => productKey(token, id)), ...previous])].slice(0, MAX_OFFERED_PRODUCTS);
    if (existing && offered.length === previous.length && offered.every((id, index) => id === previous[index])) return token;
    const account = { userId, token, ...(offered.length ? { offeredProducts: offered } : {}) };
    write(next => {
      const index = next.accounts.findIndex(item => item.userId === userId);
      if (index < 0) next.accounts.push(account);
      else next.accounts[index] = account;
    });
    return token;
  }

  function save(row) {
    write(next => {
      const index = next.purchases.findIndex(item => item.id === row.id);
      if (index < 0) next.purchases.push(row);
      else next.purchases[index] = row;
    });
  }

  function removeUser(userId) {
    if (!accountByUser(userId) && !read().purchases.some(row => row.userId === userId)) return;
    write(next => {
      next.accounts = next.accounts.filter(item => item.userId !== userId);
      next.purchases = next.purchases.map(row => row.userId === userId ? { id: row.id, erased: true } : row);
    });
  }

  const pending = () => read().purchases.filter(row => row.pending).map(row => row.id);
  const recoverableProductIds = userId => new Set(read().purchases
    .filter(row => row.userId === userId && (row.credits || row.quotedCredits || appleRefundPercentage(row.decision) === APPLE_FULL_REFUND))
    .map(row => row.productId).reverse());
  return { accountToken, accountByUser, accountByToken, wasOffered, purchaseKey, byKey, save, pending, removeUser, recoverableProductIds };
}
