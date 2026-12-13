import fs from 'node:fs';
import path from 'node:path';
import { PLAY_PACKAGE, googlePlayStoreConfig, googlePlayStorePackageName } from './store-google-config.js';
import { createGooglePurchaseJournal } from './store-google-journal.js';
import { createGooglePlayPublisher, createGooglePublisherTokenProvider } from './store-google-provider.js';
import { createGooglePlayPushVerifier } from './store-google-push-auth.js';
import { createGooglePlayBilling } from './store-google-routes.js';

export function createGooglePlayStoreRuntime({ env, dataDir, origin, secret, wallet, readSession, accountExists, readBody, json,
  onConfigurationError }) {
  const folder = path.join(dataDir, 'billing', 'google-play');
  const fileOf = packageName => path.join(folder, `${packageName}.enc`);
  let billing = createGooglePlayBilling({ cfg: null });
  let activePackage;
  let cfg;
  try { cfg = googlePlayStoreConfig(env); }
  catch { onConfigurationError?.(); }
  try {
    const packageName = cfg?.packageName ?? googlePlayStorePackageName(env);
    if (packageName && (cfg || fs.existsSync(fileOf(packageName)))) {
      const site = new URL(origin);
      if (site.protocol !== 'https:' || site.username || site.password) throw new Error('Google Play requires HTTPS');
      const getAccessToken = createGooglePublisherTokenProvider({ clientEmail: env.GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_EMAIL,
        privateKey: env.GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n') });
      const provider = createGooglePlayPublisher({ packageName, getAccessToken });
      const verifyPushToken = createGooglePlayPushVerifier({ audience: env.GOOGLE_PLAY_STORE_PUSH_AUDIENCE,
        serviceAccountEmail: env.GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_EMAIL,
        serviceAccountSubject: env.GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT });
      billing = createGooglePlayBilling({ cfg, recoveryPackageName: packageName, file: fileOf(packageName), secret, wallet, readSession, accountExists, readBody, json,
        provider, verifyPushToken, pushSubscription: env.GOOGLE_PLAY_STORE_PUSH_SUBSCRIPTION });
      activePackage = packageName;
    }
  } catch { onConfigurationError?.(); }

  function removeUser(uid) {
    let failed = false;
    try { billing.removeUser(uid); }
    catch { failed = true; }
    let files;
    try { files = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT' || failed) throw new Error('Google Play account removal unavailable'); return; }
    // Old package journals remain locally erasable when the pilot or its credentials are off.
    for (const file of files) {
      const packageName = file.name.endsWith('.enc') ? file.name.slice(0, -4) : '';
      if (!file.isFile() || !PLAY_PACKAGE.test(packageName) || packageName === activePackage) continue;
      try { createGooglePurchaseJournal({ file: fileOf(packageName), secret, packageName }).removeUser(uid); }
      catch { failed = true; }
    }
    if (failed) throw new Error('Google Play account removal unavailable');
  }

  let lastRecoveryStatus;
  let lastReportedGap = 0;
  async function retryUnfinished() {
    const result = await billing.retryUnfinished();
    const recovery = result?.voided;
    if (!recovery) return result;
    if (recovery.status !== lastRecoveryStatus) {
      if (recovery.status === 'permission-unavailable') console.warn('Google Play Voided Purchases requires permission to view financial reports');
      if (recovery.status === 'retry') console.warn('Google Play Voided Purchases reconciliation will retry');
      lastRecoveryStatus = recovery.status;
    }
    if (recovery.gapUntil > lastReportedGap) {
      console.warn('Google Play Voided Purchases history expired before the previous checkpoint was reconciled');
      lastReportedGap = recovery.gapUntil;
    }
    return result;
  }
  return { ...billing, enabled: !!activePackage, removeUser, retryUnfinished };
}
