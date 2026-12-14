import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { runGooglePlayPreflight } from '../billing/store-google-preflight.js';

const PACKAGE = 'com.example.pilot';
const SKU = 'credits_test';
const OAUTH = 'https://oauth2.googleapis.com/token';
const VOIDED_PATH = `/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases`;
const ORIGIN = 'https://budboost.example';
const CREDENTIAL = 'fixture-oauth-token-keep-private';
const EMAIL = 'publisher-private@example-fixture.iam.gserviceaccount.com';
const SUBJECT = '98765432109876543210';
const ACCOUNT = 'buddy-fixture-account-private';
const PRICE = { currencyCode: 'BRL', units: '9', nanos: 900_000_000 };
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });

function setup(fixtures = {}, overrides = {}, voidedResponse = {}) {
  const responses = new Map(Object.entries(fixtures));
  const calls = [];
  const env = Object.freeze({ GOOGLE_PLAY_STORE_PILOT: '0', GOOGLE_PLAY_STORE_PACKAGE: PACKAGE,
    GOOGLE_PLAY_STORE_PRODUCTS: JSON.stringify([...responses.keys()].map(productId => ({ productId, credits: 10 }))),
    GOOGLE_PLAY_STORE_ACCOUNTS: ACCOUNT, GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_EMAIL: EMAIL,
    GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY: PRIVATE_KEY.replace(/\n/g, '\\n'),
    GOOGLE_PLAY_STORE_PUSH_AUDIENCE: `${ORIGIN}/api/billing/store/google-play/rtdn`,
    GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_EMAIL: 'push-private@example-fixture.iam.gserviceaccount.com',
    GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT: SUBJECT,
    GOOGLE_PLAY_STORE_PUSH_SUBSCRIPTION: 'projects/fixture-project/subscriptions/fixture-private-subscription', ...overrides });
  const run = args => runGooglePlayPreflight({ origin: ORIGIN, region: 'BR', currency: 'BRL', env, ...args,
    async fetchImpl(url, request) {
      calls.push([url, request]);
      if (url === OAUTH) {
        assert.equal(request.method, 'POST');
        return Response.json({ access_token: CREDENTIAL, token_type: 'Bearer', expires_in: 3600 });
      }
      const target = new URL(url);
      assert.equal(target.origin, 'https://androidpublisher.googleapis.com');
      assert.equal(request.method, 'GET');
      assert.equal(request.body, undefined);
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, `Bearer ${CREDENTIAL}`);
      if (target.pathname === VOIDED_PATH) return typeof voidedResponse === 'number'
        ? new Response('private refund diagnostics', { status: voidedResponse })
        : Response.json(voidedResponse);
      const prefix = `/androidpublisher/v3/applications/${PACKAGE}/oneTimeProducts/`;
      assert.ok(target.pathname.startsWith(prefix));
      const sku = target.pathname.slice(prefix.length);
      assert.ok(responses.has(sku));
      const content = responses.get(sku);
      return typeof content === 'number' ? new Response('private provider diagnostics', { status: content })
        : Response.json({ packageName: PACKAGE, productId: sku, ...content });
    } });
  return { calls, env, run };
}

function option({ price = PRICE, regionCode = 'BR', availability = 'AVAILABLE', ...overrides } = {}) {
  return { purchaseOptionId: 'regular-br', state: 'ACTIVE', buyOption: {},
    regionalPricingAndAvailabilityConfigs: [{ regionCode, availability, price }], ...overrides };
}

test('reads a valid candidate while the configured pilot stays off and emits only safe evidence', async () => {
  const s = setup({ [SKU]: { purchaseOptions: [option()], unrelated: { diagnostics: 'private provider diagnostics' } } });
  const report = await s.run();
  assert.equal(report.pilotEnabled, false);
  assert.equal(s.env.GOOGLE_PLAY_STORE_PILOT, '0');
  assert.equal(report.candidate, 'valido');
  assert.equal(report.packageName, PACKAGE);
  assert.equal(report.region, 'BR');
  assert.equal(report.currency, 'BRL');
  assert.equal(report.rtdnConfiguration, 'formato-valido');
  assert.equal(report.publisherCatalogAccess, 'confirmado');
  assert.equal(report.publisherVoidedPurchasesAccess, 'confirmado');
  assert.equal(report.catalogVerified, true);
  assert.deepEqual(report.products, [{ productId: SKU, status: 'confirmado' }]);
  assert.ok(report.notVerified.includes('entrega-rtdn'));
  assert.ok(report.notVerified.includes('regiao-e-licenca-do-testador'));
  assert.equal(s.calls.length, 3);
  const voided = new URL(s.calls.at(-1)[0]);
  assert.equal(voided.pathname, VOIDED_PATH);
  assert.equal(voided.searchParams.get('fields'), 'pageInfo');

  const serialized = JSON.stringify(report);
  for (const value of [ACCOUNT, EMAIL, SUBJECT, 'fixture-private-subscription', CREDENTIAL, 'BEGIN PRIVATE KEY',
    'private provider diagnostics', 'regionalPricingAndAvailabilityConfigs']) assert.ok(!serialized.includes(value));
});

test('requires one direct buy option with the expected region, quantity and payable price', async () => {
  const s = setup({
    not_active: { purchaseOptions: [option({ state: 'INACTIVE_PUBLISHED' })] },
    rental_only: { purchaseOptions: [option({ buyOption: undefined, rentOption: { rentalPeriod: 'P1D' } })] },
    wrong_region: { purchaseOptions: [option({ regionCode: 'US' })] },
    special_offer: { purchaseOptions: [option({ availability: 'AVAILABLE_FOR_OFFERS_ONLY' })] },
    two_regular: { purchaseOptions: [option(), option({ purchaseOptionId: 'other-active' })] },
    multiple_units: { purchaseOptions: [option({ buyOption: { multiQuantityEnabled: true } })] },
    wrong_currency: { purchaseOptions: [option({ price: { ...PRICE, currencyCode: 'USD' } })] },
    free: { purchaseOptions: [option({ price: { currencyCode: 'BRL' } })] },
    submicro: { purchaseOptions: [option({ price: { ...PRICE, nanos: 1 } })] },
    too_large: { purchaseOptions: [option({ price: { ...PRICE, units: '9223372036854775807' } })] },
    wrong_identity: { productId: 'different', purchaseOptions: [option()] },
  });
  const report = await s.run();
  assert.equal(report.catalogVerified, false);
  assert.equal(report.publisherCatalogAccess, 'confirmado');
  assert.deepEqual(Object.fromEntries(report.products.map(({ productId, status }) => [productId, status])), {
    not_active: 'sem-compra-direta-ativa', rental_only: 'sem-compra-direta-ativa', wrong_region: 'indisponivel-na-regiao',
    special_offer: 'indisponivel-na-regiao', two_regular: 'opcoes-diretas-ambiguas', multiple_units: 'multiquantidade-habilitada',
    wrong_currency: 'moeda-divergente', free: 'preco-invalido', submicro: 'preco-invalido', too_large: 'preco-invalido',
    wrong_identity: 'identidade-divergente',
  });
  assert.equal(s.calls.length, 13);
});

test('checks refund access separately from a valid Play catalog and does not expose purchase data', async () => {
  const fixtures = { [SKU]: { purchaseOptions: [option()] } };
  for (const [response, status] of [
    [403, 'acesso-negado'],
    [404, 'pacote-nao-localizado'],
    [429, 'limite-do-provedor'],
    [[], 'resposta-invalida'],
    [{ voidedPurchases: [{ purchaseToken: 'private-fixture-purchase' }] }, 'confirmado'],
  ]) {
    const s = setup(fixtures, {}, response);
    const report = await s.run();
    assert.equal(report.rtdnConfiguration, 'formato-valido');
    assert.equal(report.catalogVerified, true);
    assert.equal(report.publisherVoidedPurchasesAccess, status);
    assert.equal(s.calls.filter(([url]) => new URL(url).pathname === VOIDED_PATH).length, 1);
    assert.doesNotMatch(JSON.stringify(report), /private refund diagnostics|private-fixture-purchase/);
  }
});

test('distinguishes denied and missing products without exposing the upstream error', async () => {
  const s = setup({ denied: 403, missing: 404 }, { GOOGLE_PLAY_STORE_PILOT: '1', GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT: '' });
  const report = await s.run();
  assert.equal(report.pilotEnabled, true);
  assert.equal(report.publisherCatalogAccess, 'nao-confirmado');
  assert.equal(report.catalogVerified, false);
  assert.equal(report.rtdnConfiguration, 'ausente-ou-invalido');
  assert.deepEqual(report.products, [{ productId: 'denied', status: 'acesso-negado' }, { productId: 'missing', status: 'produto-nao-localizado' }]);
  assert.ok(!JSON.stringify(report).includes('private provider diagnostics'));
});

test('invalid local inputs or missing Publisher credentials never make a network request', async () => {
  const missingConfig = setup({ [SKU]: {} }, { GOOGLE_PLAY_STORE_ACCOUNTS: '' });
  const missingCredentials = setup({ [SKU]: {} }, { GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY: '' });
  assert.equal((await missingConfig.run()).candidate, 'ausente-ou-invalido');
  const report = await missingCredentials.run();
  assert.equal(report.candidate, 'valido');
  assert.equal(report.publisherCredentials, 'ausentes-ou-invalidas');
  assert.equal(report.publisherVoidedPurchasesAccess, 'nao-verificado');
  assert.deepEqual(report.products, [{ productId: SKU, status: 'nao-verificado' }]);
  await assert.rejects(missingCredentials.run({ origin: 'https://user:private@budboost.example' }));
  await assert.rejects(missingCredentials.run({ region: 'br' }));
  await assert.rejects(missingCredentials.run({ currency: 'XYZ' }));
  assert.deepEqual(missingConfig.calls, []);
  assert.deepEqual(missingCredentials.calls, []);
});
