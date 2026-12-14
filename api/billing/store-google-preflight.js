import { pathToFileURL } from 'node:url';
import { googlePlayStoreConfig } from './store-google-config.js';
import { createGooglePlayPublisher, createGooglePublisherTokenProvider, PlayProviderError } from './store-google-provider.js';
import { createGooglePlayPushVerifier } from './store-google-push-auth.js';

const REGION = /^[A-Z]{2}$/;
const SUBSCRIPTION = /^projects\/[A-Za-z0-9_-]{1,80}\/subscriptions\/[A-Za-z0-9_.~+%-]{3,255}$/;
const OPTION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const OPTION_STATES = new Set(['DRAFT', 'ACTIVE', 'INACTIVE', 'INACTIVE_PUBLISHED']);
const AVAILABLE = 'confirmado';
const UNCHECKED = 'nao-verificado';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

function pushConfiguration(env) {
  try {
    createGooglePlayPushVerifier({ audience: env.GOOGLE_PLAY_STORE_PUSH_AUDIENCE,
      serviceAccountEmail: env.GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_EMAIL,
      serviceAccountSubject: env.GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT });
    return SUBSCRIPTION.test(env.GOOGLE_PLAY_STORE_PUSH_SUBSCRIPTION ?? '') ? 'formato-valido' : 'ausente-ou-invalido';
  } catch { return 'ausente-ou-invalido'; }
}

function upstreamStatus(error, notFound = 'produto-nao-localizado') {
  if (error instanceof PlayProviderError) {
    if (error.code === 'store-provider-auth-unavailable' || error.status === 401) return 'autenticacao-indisponivel';
    if (error.status === 403) return 'acesso-negado';
    if (error.status === 404) return notFound;
    if (error.status === 429) return 'limite-do-provedor';
    if (error.code === 'store-provider-invalid-response') return 'resposta-invalida';
  }
  return 'consulta-indisponivel';
}

function regionalPrice(price, currency) {
  if (!object(price) || typeof price.currencyCode !== 'string') return 'preco-invalido';
  if (price.currencyCode !== currency) return 'moeda-divergente';
  const { units = '0', nanos = 0 } = price;
  if (typeof units !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(units) ||
      !Number.isSafeInteger(nanos) || nanos < 0 || nanos > 999_999_999 || nanos % 1000) return 'preco-invalido';
  // Play Billing returns the price as a positive Java long in currency micros.
  const micros = BigInt(units) * 1_000_000n + BigInt(nanos / 1000);
  return micros > 0n && micros <= 9_223_372_036_854_775_807n ? AVAILABLE : 'preco-invalido';
}

function catalogStatus(product, region, currency) {
  const options = product.purchaseOptions ?? [];
  if (!Array.isArray(options) || options.some(option => !object(option) || typeof option.purchaseOptionId !== 'string' ||
      !OPTION_ID.test(option.purchaseOptionId) || !OPTION_STATES.has(option.state) ||
      (object(option.buyOption) === object(option.rentOption)))) return 'resposta-invalida';
  const direct = options.filter(option => option.state === 'ACTIVE' && option.buyOption);
  if (!direct.length) return 'sem-compra-direta-ativa';
  const available = [];
  for (const option of direct) {
    const pricing = option.regionalPricingAndAvailabilityConfigs ?? [];
    if (!Array.isArray(pricing) || pricing.some(item => !object(item))) return 'resposta-invalida';
    const match = pricing.filter(entry => entry.regionCode === region);
    if (match.length > 1) return 'resposta-invalida';
    if (match[0]?.availability === 'AVAILABLE') available.push({ option, price: match[0].price });
  }
  if (!available.length) return 'indisponivel-na-regiao';
  if (available.length > 1) return 'opcoes-diretas-ambiguas';
  const [{ option, price }] = available;
  if (option.buyOption.multiQuantityEnabled === true) return 'multiquantidade-habilitada';
  if (option.buyOption.multiQuantityEnabled !== undefined && option.buyOption.multiQuantityEnabled !== false) return 'resposta-invalida';
  return regionalPrice(price, currency);
}

/** Checks the Play catalog and access to refund recovery without enabling the pilot. */
export async function runGooglePlayPreflight({ origin, region, currency, env = process.env, fetchImpl } = {}) {
  const site = typeof origin === 'string' && URL.parse(origin);
  if (!site || site.protocol !== 'https:' || site.username || site.password || site.href !== `${site.origin}/` ||
      typeof region !== 'string' || !REGION.test(region) || !Intl.supportedValuesOf('currency').includes(currency)) {
    throw new Error('Informe uma origem HTTPS, um código de região e a moeda esperada.');
  }
  const report = {
    pilotEnabled: env.GOOGLE_PLAY_STORE_PILOT === '1', region, currency,
    candidate: 'ausente-ou-invalido', rtdnConfiguration: pushConfiguration(env),
    publisherCredentials: UNCHECKED, publisherCatalogAccess: UNCHECKED, publisherVoidedPurchasesAccess: UNCHECKED,
    catalogVerified: false, products: [],
    notVerified: ['regiao-e-licenca-do-testador', 'consulta-de-recibo-e-consumo', 'entrega-rtdn', 'compra-e-estorno'],
  };
  let cfg;
  try { cfg = googlePlayStoreConfig({ ...env, GOOGLE_PLAY_STORE_PILOT: '1' }); }
  catch { return report; }
  report.candidate = 'valido';
  report.packageName = cfg.packageName;
  report.products = cfg.products.map(({ productId }) => ({ productId, status: UNCHECKED }));

  let getAccessToken;
  try {
    getAccessToken = createGooglePublisherTokenProvider({ clientEmail: env.GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_EMAIL,
      privateKey: env.GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n'), fetchImpl });
  } catch {
    report.publisherCredentials = 'ausentes-ou-invalidas';
    return report;
  }
  report.publisherCredentials = 'formato-valido';
  report.publisherCatalogAccess = 'nao-confirmado';
  const provider = createGooglePlayPublisher({ packageName: cfg.packageName, getAccessToken, fetchImpl });
  for (const product of report.products) {
    try {
      const result = await provider.lookupOneTimeProduct(product.productId);
      if (result.packageName !== cfg.packageName || result.productId !== product.productId) {
        product.status = 'identidade-divergente';
        continue;
      }
      report.publisherCatalogAccess = AVAILABLE;
      product.status = catalogStatus(result, region, currency);
    } catch (error) {
      product.status = upstreamStatus(error);
      if (product.status === 'autenticacao-indisponivel') break;
    }
  }
  report.catalogVerified = report.products.every(product => product.status === AVAILABLE);
  if (!report.products.some(product => product.status === 'autenticacao-indisponivel')) {
    try {
      await provider.checkVoidedPurchasesAccess();
      report.publisherVoidedPurchasesAccess = AVAILABLE;
    } catch (error) {
      report.publisherVoidedPurchasesAccess = upstreamStatus(error, 'pacote-nao-localizado');
    }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , origin, region, currency, ...extra] = process.argv;
  try {
    if (extra.length) throw new Error();
    const report = await runGooglePlayPreflight({ origin, region, currency });
    console.log(JSON.stringify(report, null, 2));
    if (!report.catalogVerified || report.publisherVoidedPurchasesAccess !== AVAILABLE ||
        report.rtdnConfiguration !== 'formato-valido') process.exitCode = 1;
  } catch {
    console.error('Uso: node api/billing/store-google-preflight.js <origem HTTPS> <região> <moeda>');
    process.exitCode = 2;
  }
}
