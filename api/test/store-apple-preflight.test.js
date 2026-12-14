import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAppleStorePreflight } from '../billing/store-apple-preflight.js';

const ORIGIN = 'https://budboost.example';
const BUNDLE = 'com.budboost.fixture';
const TIME = Date.parse('2026-12-10T13:00:00Z');
const PRODUCT = 'buddy.credits.fixture';
const TEST_ACCOUNT = 'synthetic-account-only';
const ISSUER = '9280e87a-ae91-4880-897b-f8aa89535139';
const KEY_ID = 'SYNTHETIC1';
const PRIVATE_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const ENV = {
  APPLE_STORE_PILOT: '0', APPLE_STORE_BUNDLE_ID: BUNDLE, APPLE_STORE_ACCOUNTS: TEST_ACCOUNT,
  APPLE_STORE_PRODUCTS: JSON.stringify([{ productId: PRODUCT, credits: 24 }]),
  APPLE_STORE_ISSUER_ID: ISSUER, APPLE_STORE_KEY_ID: KEY_ID, APPLE_STORE_PRIVATE_KEY: PRIVATE_KEY.replaceAll('\n', '\\n'),
};

const probe = (overrides = {}) => runAppleStorePreflight({ origin: ORIGIN, env: { ...ENV, ...overrides }, now: () => TIME });

test('checks the configured Sandbox with purchases paused and reports no credentials or signed data', async t => {
  const signedPayload = 'fake.notification.payload';
  const paginationToken = 'fixture-next-page';
  const send = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.href, 'https://api.storekit-sandbox.apple.com/inApps/v1/notifications/history');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    const endDate = TIME - 120_000;
    assert.deepEqual(JSON.parse(request.body), { startDate: endDate - 86_400_000, endDate, notificationType: 'TEST' });
    assert.match(request.headers.Authorization, /^Bearer /);
    return Response.json({ notificationHistory: [{ signedPayload }], hasMore: true, paginationToken });
  });
  const report = await probe();
  assert.equal(send.mock.callCount(), 1);
  assert.equal(report.pilotEnabled, false);
  assert.equal(report.bundleId, BUNDLE);
  assert.equal(report.accounts, 1);
  assert.deepEqual(report.products, [PRODUCT]);
  assert.equal(report.verificationRoots, 'formato-valido');
  assert.equal(report.historyCredentials, 'formato-valido');
  assert.equal(report.historyAccess, 'confirmado');
  assert.equal(report.serverChecksPassed, true);
  assert.ok(report.requiresDeviceOrConsole.includes('entrega-v2'));
  for (const value of [TEST_ACCOUNT, ISSUER, KEY_ID, 'PRIVATE KEY', signedPayload, paginationToken]) {
    assert.equal(JSON.stringify(report).includes(value), false);
  }
});

test('the credential probe is independent of a test account list and catalog', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ notificationHistory: [], hasMore: false }));
  const report = await probe({ APPLE_STORE_ACCOUNTS: '', APPLE_STORE_PRODUCTS: 'broken' });
  assert.equal(report.accounts, 0);
  assert.equal(report.products, null);
  assert.equal(report.historyAccess, 'confirmado');
  assert.equal(report.serverChecksPassed, false);
});

test('refuses untrusted origins, invalid bundles and incomplete credentials before calling Apple', async t => {
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected provider request'));
  for (const origin of ['http://budboost.example', 'https://user:password@budboost.example', 'https://budboost.example/path']) {
    await assert.rejects(runAppleStorePreflight({ origin, env: ENV }), /origem HTTPS/);
  }
  const invalidBundle = await probe({ APPLE_STORE_BUNDLE_ID: '../unsafe' });
  assert.equal(invalidBundle.bundleId, null);
  assert.equal(invalidBundle.historyAccess, 'nao-verificado');
  const partial = await probe({ APPLE_STORE_PRIVATE_KEY: '' });
  assert.equal(partial.historyCredentials, 'invalidas-ou-incompletas');
  assert.equal(partial.serverChecksPassed, false);
  const missing = await runAppleStorePreflight({ origin: ORIGIN, env: {} });
  assert.equal(missing.historyCredentials, 'ausentes');
  assert.equal(missing.serverChecksPassed, false);
  assert.equal(send.mock.callCount(), 0);
});

test('distinguishes rejection, rate limiting and invalid pagination without showing Apple error content', async t => {
  const privateText = 'example containing private provider information';
  let status;
  t.mock.method(globalThis, 'fetch', async () => status === 200
    ? Response.json({ notificationHistory: [], hasMore: true })
    : Response.json({ errorCode: 5000000, errorMessage: privateText }, { status }));
  for (const [code, expected] of [[401, 'autenticacao-recusada'], [403, 'acesso-negado'], [404, 'app-nao-localizado'],
    [429, 'limite-do-provedor'], [503, 'consulta-indisponivel'], [200, 'resposta-invalida']]) {
    status = code;
    const report = await probe();
    assert.equal(report.historyAccess, expected);
    assert.equal(report.serverChecksPassed, false);
    assert.equal(JSON.stringify(report).includes(privateText), false);
  }
});

test('the command reports absent configuration without making the pilot available', () => {
  const script = fileURLToPath(new URL('../billing/store-apple-preflight.js', import.meta.url));
  const outcome = spawnSync(process.execPath, [script, ORIGIN], { env: {}, encoding: 'utf8' });
  assert.equal(outcome.status, 1, outcome.stderr);
  const report = JSON.parse(outcome.stdout);
  assert.equal(report.historyCredentials, 'ausentes');
  assert.equal(report.pilotEnabled, false);
  assert.equal(report.serverChecksPassed, false);
});
