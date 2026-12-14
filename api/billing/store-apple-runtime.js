import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Environment, SignedDataVerifier, VerificationException, VerificationStatus } from '@apple/app-store-server-library';
import { createAppleHistoryRecovery } from './store-apple-history.js';
import { createApplePurchaseJournal } from './store-apple-journal.js';
import { AppleSignedDataError, createAppleStoreBilling } from './store-apple-routes.js';

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){1,15}$/;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PRODUCT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const APPLE_ROOT_FILES = ['AppleIncRootCertificate.cer', 'AppleRootCA-G2.cer', 'AppleRootCA-G3.cer'];

export function appleStoreBundleId(env) {
  const id = env.APPLE_STORE_BUNDLE_ID?.trim();
  return id && id.length <= 255 && BUNDLE_ID.test(id) ? id : null;
}

export function appleAccounts(env) {
  const accounts = (env.APPLE_STORE_ACCOUNTS || '').split(',').map(id => id.trim()).filter(Boolean);
  if (accounts.length > 50 || accounts.some(id => !ACCOUNT_ID.test(id))) throw new Error('invalid Apple pilot accounts');
  return new Set(accounts);
}

export function appleProducts(env) {
  const configured = JSON.parse(env.APPLE_STORE_PRODUCTS || '[]');
  if (!Array.isArray(configured) || !configured.length || configured.length > 12) {
    throw new Error('invalid Apple pilot configuration');
  }
  const products = configured.map(item => {
    if (typeof item?.productId !== 'string' || !PRODUCT_ID.test(item.productId) ||
        !Number.isSafeInteger(item.credits) || item.credits < 1 || item.credits > 100_000) throw new Error('invalid Apple pilot product');
    return { productId: item.productId, credits: item.credits };
  });
  if (new Set(products.map(item => item.productId)).size !== products.length) throw new Error('duplicate Apple pilot product');
  return products;
}

export function createAppleSandboxVerifier(bundleId) {
  const rootCertificates = APPLE_ROOT_FILES.map(file => {
    const der = fs.readFileSync(new URL(`./apple-certs/${file}`, import.meta.url));
    const cert = new X509Certificate(der);
    if (!cert.ca || !cert.verify(cert.publicKey) || !cert.raw.equals(der)) throw new Error('invalid Apple root');
    return der;
  });
  const verifier = new SignedDataVerifier(rootCertificates, true, Environment.SANDBOX, bundleId);
  async function verify(method, jws) {
    try { return await verifier[method](jws); }
    catch (error) {
      if (error instanceof VerificationException && error.status !== VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
        throw new AppleSignedDataError();
      }
      throw new Error('Apple signed data verification unavailable');
    }
  }
  return {
    verifyAndDecodeTransaction: jws => verify('verifyAndDecodeTransaction', jws),
    verifyAndDecodeNotification: jws => verify('verifyAndDecodeNotification', jws)
  };
}

export function createAppleStoreRuntime({ env, dataDir, origin, secret, wallet, readSession, accountExists, readBody, json,
  onConfigurationError }) {
  const folder = path.join(dataDir, 'billing', 'apple-store');
  const fileOf = bundleId => path.join(folder, `${bundleId}.enc`);
  let billing = createAppleStoreBilling({ cfg: null });
  let history = { enabled: false };
  let activeBundle;
  let invalid = false;
  try {
    const bundleId = appleStoreBundleId(env);
    const hasJournal = bundleId && fs.existsSync(fileOf(bundleId));
    const wantsPurchases = env.APPLE_STORE_PILOT === '1';
    if (wantsPurchases || hasJournal) {
      const site = new URL(origin);
      if (!bundleId || site.protocol !== 'https:' || site.username || site.password || typeof readSession !== 'function' ||
          typeof accountExists !== 'function' || typeof wallet?.setGrant !== 'function' || typeof wallet.eligible !== 'function') {
        throw new Error('Apple pilot requires HTTPS and paired device authorization');
      }
      const verifier = createAppleSandboxVerifier(bundleId);
      let accounts = new Set();
      let products = [];
      try {
        accounts = appleAccounts(env);
        if (wantsPurchases) {
          if (!accounts.size) throw new Error('Apple pilot requires at least one account');
          products = appleProducts(env);
        }
      } catch { invalid = true; }
      try {
        history = createAppleHistoryRecovery({ env, dataDir, bundleId, secret,
          replayNotification: payload => billing.replayNotification(payload) });
      } catch {
        invalid = true;
        products = [];
      }
      if (products.length || hasJournal) {
        billing = createAppleStoreBilling({ cfg: { bundleId, accounts, products }, file: fileOf(bundleId), secret, wallet,
          readSession, accountExists, readBody, json, verifier, lookupTransaction: history.lookupTransaction });
        activeBundle = bundleId;
      }
    }
  } catch { invalid = true; }
  if (invalid) onConfigurationError?.();

  function removeUser(uid) {
    let failed = false;
    try { billing.removeUser(uid); }
    catch { failed = true; }
    let files;
    try { files = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT' || failed) throw new Error('Apple store account removal unavailable'); return; }
    for (const file of files) {
      const bundleId = file.name.endsWith('.enc') ? file.name.slice(0, -4) : '';
      if (!file.isFile() || !BUNDLE_ID.test(bundleId) || bundleId === activeBundle) continue;
      try { createApplePurchaseJournal({ file: fileOf(bundleId), secret, bundleId }).removeUser(uid); }
      catch { failed = true; }
    }
    if (failed) throw new Error('Apple store account removal unavailable');
  }

  return { ...billing, enabled: !!activeBundle, removeUser, history: activeBundle ? history : { enabled: false } };
}
