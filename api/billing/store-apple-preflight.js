import { pathToFileURL } from 'node:url';
import { APIException } from '@apple/app-store-server-library';
import { checkAppleHistoryAccess, createAppleHistoryClient } from './store-apple-history.js';
import { appleAccounts, appleProducts, appleStoreBundleId, createAppleSandboxVerifier } from './store-apple-runtime.js';

const UNCHECKED = 'nao-verificado';

function upstreamStatus(error) {
  if (error instanceof APIException) {
    switch (error.httpStatusCode) {
      case 401: return 'autenticacao-recusada';
      case 403: return 'acesso-negado';
      case 404: return 'app-nao-localizado';
      case 429: return 'limite-do-provedor';
    }
  }
  return 'consulta-indisponivel';
}

export async function runAppleStorePreflight({ origin, env = process.env, now = Date.now } = {}) {
  const site = typeof origin === 'string' && URL.parse(origin);
  if (!site || site.protocol !== 'https:' || site.href !== `${site.origin}/`) throw new Error('Informe uma origem HTTPS.');

  const bundleId = appleStoreBundleId(env);
  const hasCredentials = [env.APPLE_STORE_ISSUER_ID, env.APPLE_STORE_KEY_ID, env.APPLE_STORE_PRIVATE_KEY]
    .some(value => !!value?.trim());
  const report = {
    mode: 'sandbox', pilotEnabled: env.APPLE_STORE_PILOT === '1',
    bundleId, accounts: null, products: null, verificationRoots: UNCHECKED,
    historyCredentials: hasCredentials ? UNCHECKED : 'ausentes', historyAccess: UNCHECKED,
    serverChecksPassed: false,
    requiresDeviceOrConsole: ['catalogo-storekit', 'conta-e-build-de-teste', 'entrega-v2', 'compra-e-estorno'],
  };

  try { report.accounts = appleAccounts(env).size; } catch { /* Invalid tester list. */ }
  try { report.products = appleProducts(env).map(({ productId }) => productId); } catch { /* Invalid local catalog. */ }
  if (!bundleId) return report;
  try {
    createAppleSandboxVerifier(bundleId);
    report.verificationRoots = 'formato-valido';
  } catch { report.verificationRoots = 'ausentes-ou-invalidas'; }
  if (!hasCredentials) return report;

  let client;
  try { client = createAppleHistoryClient(env, bundleId); }
  catch {
    report.historyCredentials = 'invalidas-ou-incompletas';
    return report;
  }
  report.historyCredentials = 'formato-valido';
  try { report.historyAccess = await checkAppleHistoryAccess(client, now); }
  catch (error) { report.historyAccess = upstreamStatus(error); }
  report.serverChecksPassed = report.accounts > 0 && !!report.products?.length &&
    report.verificationRoots === 'formato-valido' && report.historyAccess === 'confirmado';
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , origin, ...extra] = process.argv;
  try {
    if (extra.length) throw new Error();
    const report = await runAppleStorePreflight({ origin });
    console.log(JSON.stringify(report, null, 2));
    if (!report.serverChecksPassed) process.exitCode = 1;
  } catch {
    console.error('Uso: node api/billing/store-apple-preflight.js <origem HTTPS>');
    process.exitCode = 2;
  }
}
