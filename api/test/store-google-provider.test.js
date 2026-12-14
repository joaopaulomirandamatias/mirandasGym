import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { test } from 'node:test';
import { googlePlayStoreConfig } from '../billing/store-google-config.js';
import { createGooglePlayPublisher, createGooglePublisherTokenProvider } from '../billing/store-google-provider.js';
import { createGooglePlayPushVerifier } from '../billing/store-google-push-auth.js';

const PACKAGE = 'com.example.playtest';
const CLIENT = 'publisher@app-test.iam.gserviceaccount.com';
const NOW = Date.parse('2026-01-02T12:05:00Z');
const SEC = Math.floor(NOW / 1000);
const CREDENTIAL = 'test-access-token-only';
const PUSH = 'pubsub@app-test.iam.gserviceaccount.com';
const SUBJECT = '12345678901234567890';
const AUDIENCE = 'https://example.test/api/billing/store/google-play/rtdn';
const PRODUCT = 'credits_test_1';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

test('Google Play configuration uses explicit package, private catalog, and allowlist', () => {
  const env = { GOOGLE_PLAY_STORE_PILOT: '1', GOOGLE_PLAY_STORE_PACKAGE: PACKAGE, GOOGLE_PLAY_STORE_ACCOUNTS: 'ana,bia',
    GOOGLE_PLAY_STORE_PRODUCTS: JSON.stringify([{ productId: PRODUCT, credits: 10, amount: 9999 }]) };
  assert.equal(googlePlayStoreConfig({ ...env, GOOGLE_PLAY_STORE_PILOT: '0' }), null);
  assert.deepEqual(googlePlayStoreConfig(env), { packageName: PACKAGE, accounts: new Set(['ana', 'bia']),
    products: [{ productId: PRODUCT, credits: 10 }] });
  assert.throws(() => googlePlayStoreConfig({ ...env, GOOGLE_PLAY_STORE_PACKAGE: 'https://foreign.test' }));
  assert.throws(() => googlePlayStoreConfig({ ...env, GOOGLE_PLAY_STORE_ACCOUNTS: '' }));
  assert.throws(() => googlePlayStoreConfig({ ...env,
    GOOGLE_PLAY_STORE_PRODUCTS: JSON.stringify([{ productId: PRODUCT, credits: -10 }]) }));
});

test('publisher lookup and consumption use the fixed Google endpoints and an empty consume body', async () => {
  const calls = [];
  const app = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL, async fetchImpl(url, args) {
    calls.push([url, args]);
    return args.method === 'POST' ? new Response(null, { status: 204 }) : Response.json({ purchaseStateContext: { purchaseState: 'PENDING' } });
  } });
  const token = 'example.token+/';
  assert.equal((await app.lookupPurchase(token)).purchaseStateContext.purchaseState, 'PENDING');
  await app.consumePurchase(PRODUCT, token);
  const root = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases`;
  assert.equal(calls[0][0], `${root}/productsv2/tokens/example.token%2B%2F`);
  assert.equal(calls[1][0], `${root}/products/${PRODUCT}/tokens/example.token%2B%2F:consume`);
  assert.deepEqual(calls.map(([, { method, body, redirect, headers }]) => [method, body, redirect, headers.Authorization]),
    [['GET', undefined, 'error', `Bearer ${CREDENTIAL}`], ['POST', undefined, 'error', `Bearer ${CREDENTIAL}`]]);
  assert.throws(() => app.lookupPurchase('path?forged'));
  assert.throws(() => app.consumePurchase('../something', token));
});

test('publisher refreshes once after a rejected access token and hides upstream error payloads', async () => {
  let requests = 0;
  const tokenArgs = [];
  const app = createGooglePlayPublisher({ packageName: PACKAGE,
    async getAccessToken(args) { tokenArgs.push(args); return CREDENTIAL; }, async fetchImpl() {
      requests++;
      if (requests === 1) return new Response('private upstream text', { status: 401 });
      if (requests === 2) return new Response('private upstream text', { status: 404 });
      if (requests === 3) return new Response(null, { status: 410 });
      return new Response('private upstream text', { status: 403 });
    } });
  await assert.rejects(app.lookupPurchase('testtoken-a'), { code: 'store-provider-rejected', status: 404 });
  assert.deepEqual(tokenArgs, [undefined, { rejected: CREDENTIAL }]);
  assert.equal(await app.lookupPurchase('testtoken-gone'), null);
  await assert.rejects(app.consumePurchase(PRODUCT, 'testtoken-a'), error => error.message === 'store-provider-rejected' && error.status === 403);
});

test('one-time product lookup reads only the official package and SKU and requests catalog fields', async () => {
  const calls = [];
  const body = { packageName: PACKAGE, productId: PRODUCT, purchaseOptions: [] };
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL,
    async fetchImpl(url, options) {
      calls.push([new URL(url), options]);
      return Response.json(body);
    } });
  assert.deepEqual(await provider.lookupOneTimeProduct(PRODUCT), body);
  assert.equal(calls.length, 1);
  const [[url, request]] = calls;
  assert.equal(url.origin, 'https://androidpublisher.googleapis.com');
  assert.equal(url.pathname, `/androidpublisher/v3/applications/${PACKAGE}/oneTimeProducts/${PRODUCT}`);
  assert.match(url.searchParams.get('fields'), /^packageName,productId,purchaseOptions\(/);
  assert.equal(request.method, 'GET');
  assert.equal(request.redirect, 'error');
  assert.equal(request.body, undefined);
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(request.headers.Authorization, `Bearer ${CREDENTIAL}`);
  assert.throws(() => provider.lookupOneTimeProduct('../escape'));
  assert.equal(calls.length, 1);
});

test('one-time product lookup rejects oversized streaming responses and refuses redirects', async () => {
  let reads = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(70 * 1024)); },
    cancel() { cancelled = true; },
  });
  const responses = [
    new Response('{}', { headers: { 'content-length': '999999' } }),
    new Response(stream),
    new Response(null, { status: 302, headers: { location: 'https://fixture.invalid' } }),
  ];
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL,
    async fetchImpl() { return responses[reads++]; } });
  await assert.rejects(provider.lookupOneTimeProduct(PRODUCT), { code: 'store-provider-invalid-response' });
  await assert.rejects(provider.lookupOneTimeProduct(PRODUCT), { code: 'store-provider-invalid-response' });
  assert.equal(cancelled, true);
  await assert.rejects(provider.lookupOneTimeProduct(PRODUCT), { code: 'store-provider-rejected', status: 302 });
  assert.equal(reads, 3);
});

test('Voided Purchases reads this package, requests complete one-time voids and follows the official token', async () => {
  const calls = [];
  const pageToken = 'continuation+/=?fixture';
  const purchase = { purchaseToken: 'fixture-refund-token', orderId: 'GPA.1-2-3-4' };
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL, async fetchImpl(url, args) {
    calls.push([new URL(url), args]);
    if (calls.length === 1) return Response.json({ voidedPurchases: [purchase], tokenPagination: { nextPageToken: pageToken } });
    if (calls.length === 2) return Response.json({});
    return new Response('private provider reply', { status: 403 });
  } });
  const bounds = { startMs: NOW - 120_000, endMs: NOW };
  assert.deepEqual(await provider.listVoidedPurchases(bounds), { purchases: [purchase], nextPageToken: pageToken });
  assert.deepEqual(await provider.listVoidedPurchases({ ...bounds, pageToken }), { purchases: [], nextPageToken: null });
  assert.equal(calls[0][0].searchParams.get('startTime'), String(bounds.startMs));
  assert.equal(calls[0][0].searchParams.get('endTime'), String(bounds.endMs));
  assert.equal(calls[1][0].searchParams.has('startTime'), false);
  assert.equal(calls[1][0].searchParams.has('endTime'), false);
  assert.equal(calls[1][0].searchParams.get('token'), pageToken);
  for (const [url, request] of calls) {
    assert.equal(url.origin, 'https://androidpublisher.googleapis.com');
    assert.equal(url.pathname, `/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases`);
    assert.equal(url.searchParams.get('type'), '0');
    assert.equal(url.searchParams.get('includeQuantityBasedPartialRefund'), 'false');
    assert.equal(url.searchParams.get('maxResults'), '100');
    assert.equal(request.method, 'GET');
    assert.equal(request.body, undefined);
    assert.equal(request.headers.Authorization, `Bearer ${CREDENTIAL}`);
  }
  await assert.rejects(provider.listVoidedPurchases(bounds), { code: 'store-provider-rejected', status: 403 });
  await assert.rejects(provider.listVoidedPurchases({ ...bounds, pageToken: 'x'.repeat(4097) }), /invalid Google Play voided purchase window/);
});

test('Voided Purchases access checks only page metadata for the configured package and returns no data', async () => {
  const requests = [];
  const bodies = [{}, { pageInfo: { resultPerPage: 1, startIndex: 0, totalResults: 15 } }];
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL, async fetchImpl(url, options) {
    requests.push([new URL(url), options]);
    return Response.json(bodies.shift());
  } });
  assert.equal(await provider.checkVoidedPurchasesAccess(), undefined);
  assert.equal(requests.length, 1);
  assert.equal(await provider.checkVoidedPurchasesAccess(), undefined);
  assert.equal(requests.length, 2);
  for (const [url, request] of requests) {
    assert.equal(url.origin, 'https://androidpublisher.googleapis.com');
    assert.equal(url.pathname, `/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases`);
    assert.deepEqual([...url.searchParams], [['type', '0'], ['maxResults', '1'], ['fields', 'pageInfo']]);
    assert.equal(request.method, 'GET');
    assert.equal(request.body, undefined);
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(request.headers.Authorization, `Bearer ${CREDENTIAL}`);
  }
});

test('Voided Purchases access errors are bounded, sanitized, and use one request even on denied credentials', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(70 * 1024)); },
    cancel() { cancelled = true; },
  });
  const responses = [
    new Response('private response details', { status: 403 }),
    new Response('private access token details', { status: 401 }),
    new Response('private invalid JSON response'),
    new Response(stream),
  ];
  let requests = 0;
  const provider = createGooglePlayPublisher({ packageName: PACKAGE, getAccessToken: async () => CREDENTIAL,
    async fetchImpl() { return responses[requests++]; } });
  for (const status of [403, 401]) {
    await assert.rejects(provider.checkVoidedPurchasesAccess(), error =>
      error.message === 'store-provider-rejected' && error.status === status && error.cause === undefined);
  }
  for (let index = 0; index < 2; index++) {
    await assert.rejects(provider.checkVoidedPurchasesAccess(), error =>
      error.message === 'store-provider-invalid-response' && error.status === 502 && error.cause === undefined);
  }
  assert.equal(cancelled, true);
  assert.equal(requests, 4);
});

test('service account OAuth uses an RS256 assertion with only the Android Publisher scope', async () => {
  let calls = 0;
  const get = createGooglePublisherTokenProvider({ clientEmail: CLIENT, now: () => NOW,
    privateKey: key.privateKey.export({ type: 'pkcs8', format: 'pem' }), async fetchImpl(url, options) {
      calls++;
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [header, claims, signature] = options.body.get('assertion').split('.');
      assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
      assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), {
        iss: CLIENT, aud: url, scope: 'https://www.googleapis.com/auth/androidpublisher', iat: SEC, exp: SEC + 3600 });
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.publicKey, Buffer.from(signature, 'base64url')));
      return Response.json({ access_token: CREDENTIAL, token_type: 'Bearer', expires_in: 3600 });
    } });
  assert.deepEqual(await Promise.all([get(), get()]), [CREDENTIAL, CREDENTIAL]);
  assert.equal(await get(), CREDENTIAL);
  assert.equal(calls, 1);
  assert.equal(await get({ rejected: CREDENTIAL }), CREDENTIAL);
  assert.equal(calls, 2);
});

test('Google push verification pins audience, issuer, service account, subject, time, and signature', async () => {
  const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'google-key-fixture', alg: 'RS256', use: 'sig' };
  let fetches = 0;
  const verifyPush = createGooglePlayPushVerifier({ audience: AUDIENCE, serviceAccountEmail: PUSH, serviceAccountSubject: SUBJECT,
    now: () => NOW, async fetchImpl(url, opts) {
      assert.equal(url, 'https://www.googleapis.com/oauth2/v3/certs');
      assert.equal(opts.redirect, 'error');
      fetches++;
      return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'public, max-age=600' } });
    } });
  function token(overrides, metadata, signingKey = key.privateKey) {
    const payload = { iss: 'https://accounts.google.com', aud: AUDIENCE, email: PUSH, email_verified: true,
      sub: SUBJECT, iat: SEC - 10, exp: SEC + 3590, ...overrides };
    const texts = [encode({ alg: 'RS256', kid: jwk.kid, ...metadata }), encode(payload)].join('.');
    return `${texts}.${sign('RSA-SHA256', Buffer.from(texts), signingKey).toString('base64url')}`;
  }
  assert.equal(await verifyPush(token({ aud: 'https://other.test' })), false);
  assert.equal(await verifyPush(token({ email_verified: false })), false);
  assert.equal(await verifyPush(token({ sub: '1234567890123' })), false);
  assert.equal(await verifyPush(token({ exp: SEC - 1 })), false);
  assert.equal(await verifyPush(token({}, { alg: 'none' })), false);
  assert.equal(fetches, 0);
  assert.equal(await verifyPush(token()), true);
  assert.equal(await verifyPush(token({}, undefined, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)), false);
  assert.equal(await verifyPush(token({}, { kid: 'forged-key' })), false);
  assert.equal(fetches, 1);
});
