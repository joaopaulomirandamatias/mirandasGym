import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createGooglePurchaseJournal } from '../billing/store-google-journal.js';
import { boundPort, eventually } from './helpers.mjs';

const PACKAGE = 'com.example.budboost.fixture';
const PRODUCT = 'buddy.test.recarga';
const ORIGIN = 'https://budboost.example';
const BASE = '/api/billing/store/google-play';
const AUDIENCE = ORIGIN + BASE + '/rtdn';
const SUBSCRIPTION = 'projects/budboost-fixture/subscriptions/play-fixture';
const PUSH_EMAIL = 'pubsub@budboost-fixture.iam.gserviceaccount.com';
const PUSH_SUBJECT = '123456789012345678901';
const KEY_ID = 'google-mock-key';

// The child is denied all outbound fetches except these in-process mock response builders.
// A durable mock records calls across restarts so the startup reconciler is exercised over HTTP.
const preload = `
  import fs from 'node:fs';
  import http from 'node:http';
  import { setTimeout as delay } from 'node:timers/promises';
  const mockFile = process.env.BUDBOOST_TEST_GOOGLE_FIXTURE;
  const holdFile = mockFile + '.hold';
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, callback) { return listen.call(this, port, '127.0.0.1', callback); };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const state = JSON.parse(fs.readFileSync(mockFile, 'utf8'));
    let result, operation;
    if (url.href === 'https://oauth2.googleapis.com/token' && options.method === 'POST') {
      state.calls.push('oauth');
      result = Response.json({ access_token: 'publisher-access-test-fixture', token_type: 'Bearer', expires_in: 3600 });
    } else if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') {
      state.calls.push('jwks');
      result = Response.json({ keys: [state.jwk] }, { headers: { 'Cache-Control': 'public, max-age=300' } });
    } else if (url.origin === 'https://androidpublisher.googleapis.com' &&
        options.headers?.Authorization === 'Bearer publisher-access-test-fixture') {
      const parts = url.pathname.split('/');
      const token = decodeURIComponent(parts.at(-1)).replace(/:consume$/, '');
      if (url.pathname.includes('/productsv2/') && options.method === 'GET') {
        operation = 'lookup:' + token;
        state.calls.push('lookup');
        result = state.lookupStatus ? new Response(null, { status: state.lookupStatus }) :
          state.receipts[token] ? Response.json(state.receipts[token]) : new Response(null, { status: 404 });
      } else if (url.pathname === '/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases' &&
          options.method === 'GET' && !options.body && url.searchParams.get('type') === '0') {
        state.calls.push('voided');
        result = Response.json({ voidedPurchases: state.voidedPurchases || [] });
      } else if (url.pathname.endsWith(':consume') && options.method === 'POST' && !options.body) {
        operation = 'consume:' + token;
        state.calls.push('consume');
        const target = state.receipts[token];
        if (state.failConsume) {
          state.failConsume = false;
          result = new Response(null, { status: 503 });
        } else if (!target) result = new Response(null, { status: 404 });
        else {
          target.productLineItem[0].productOfferDetails.consumptionState = 'CONSUMPTION_STATE_CONSUMED';
          target.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
          result = new Response(null, { status: 204 });
        }
      }
    }
    if (!result) state.calls.push('blocked');
    fs.writeFileSync(mockFile, JSON.stringify(state));
    if (!result) throw new Error('Outbound call blocked by test fixture');
    if (operation && fs.existsSync(holdFile) && fs.readFileSync(holdFile, 'utf8') === operation) {
      fs.writeFileSync(mockFile + '.waiting', operation);
      while (fs.existsSync(holdFile)) await delay(5, undefined, { signal: options.signal });
    }
    return result;
  };
`;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'play-pilot-server-'));
  const secret = randomBytes(32).toString('hex');
  const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...google.publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' };
  const mockFile = path.join(dir, 'google-fixture.json');
  const script = path.join(dir, 'mock-fetch.mjs');
  const write = value => fs.writeFileSync(mockFile, JSON.stringify(value));
  const state = () => JSON.parse(fs.readFileSync(mockFile, 'utf8'));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [
    { id: 'ana', name: 'Ana' }, { id: 'caio', name: 'Caio' }, { id: 'admin', name: 'Admin', admin: true }
  ], creds: [], invites: [], subs: [] }));
  fs.writeFileSync(script, preload);
  write({ jwk, calls: [], receipts: {}, failConsume: false });

  let child;
  let closed;
  let address;
  let logs = '';
  async function stop() {
    if (!child) return;
    child.kill();
    await closed;
    child = null;
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  async function start(flag, extra = {}) {
    logs = '';
    child = spawn(process.execPath, ['--import', pathToFileURL(script).href, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
        ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.example', ADMIN_UIDS: '',
        BUDDY_ENABLED: '1', OPENAI_API_KEY: 'mock-test-not-used', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', ASAAS_PERSONAL_SPLIT_SANDBOX: '0',
        BUDBOOST_TEST_GOOGLE_FIXTURE: mockFile, GOOGLE_PLAY_STORE_PILOT: flag, GOOGLE_PLAY_STORE_PACKAGE: PACKAGE,
        GOOGLE_PLAY_STORE_ACCOUNTS: 'ana', GOOGLE_PLAY_STORE_PRODUCTS: JSON.stringify([{ productId: PRODUCT, credits: 7 }]),
        GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_EMAIL: 'publisher@budboost-fixture.iam.gserviceaccount.com',
        GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY: google.privateKey.export({ type: 'pkcs8', format: 'pem' }),
        GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_EMAIL: PUSH_EMAIL, GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT: PUSH_SUBJECT,
        GOOGLE_PLAY_STORE_PUSH_AUDIENCE: AUDIENCE, GOOGLE_PLAY_STORE_PUSH_SUBSCRIPTION: SUBSCRIPTION, ...extra
      }
    });
    closed = once(child, 'close');
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
    address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  }

  function credential(uid, kind) {
    const value = `${uid}:${Date.now() + 60_000}:0:${kind}`;
    return value + '.' + createHmac('sha256', secret).update(value).digest('base64url');
  }
  const web = uid => ({ Cookie: `__Host-gymsid=${credential(uid, 'c')}` });
  const bearer = (uid, kind = 'b') => ({ Authorization: `Bearer ${credential(uid, kind)}` });
  async function call(url, { headers, body, method = body ? 'POST' : 'GET' } = {}) {
    const response = await fetch(address + url, { method, signal: AbortSignal.timeout(8_000),
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  function putReceipt(token, obfuscatedExternalAccountId, orderId, { failConsume = false, purchaseState = 'PURCHASED' } = {}) {
    const current = state();
    current.failConsume = failConsume;
    current.receipts[token] = { obfuscatedExternalAccountId, orderId, testPurchaseContext: { fopType: 'TEST' },
      purchaseStateContext: { purchaseState }, purchaseCompletionTime: new Date(Date.now() - 60_000).toISOString(),
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING', productLineItem: [{ productId: PRODUCT,
        productOfferDetails: { quantity: 1, refundableQuantity: 1, consumptionState: 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED' } }] };
    write(current);
  }
  function putVoid(token, orderId) {
    const current = state();
    delete current.receipts[token];
    current.voidedPurchases = [{ purchaseToken: token, orderId }];
    write(current);
  }
  function markFullyRefunded(token) {
    const current = state();
    current.receipts[token].productLineItem[0].productOfferDetails.refundableQuantity = 0;
    write(current);
  }
  function lookupStatus(status) { write({ ...state(), lookupStatus: status }); }
  function googleToken(additionalClaims = {}) {
    const now = Math.floor(Date.now() / 1000);
    const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const encoded = `${json({ alg: 'RS256', kid: KEY_ID })}.${json({ iss: 'https://accounts.google.com', aud: AUDIENCE,
      email: PUSH_EMAIL, sub: PUSH_SUBJECT, email_verified: true, iat: now, exp: now + 3600, ...additionalClaims })}`;
    return `${encoded}.${sign('RSA-SHA256', Buffer.from(encoded), google.privateKey).toString('base64url')}`;
  }
  const journalFile = path.join(dir, 'billing', 'google-play', PACKAGE + '.enc');
  const readJournal = () => createGooglePurchaseJournal({ file: journalFile, secret, packageName: PACKAGE });
  const tokenKey = token => createHmac('sha256', secret).update(JSON.stringify(['buddy-google-play', PACKAGE, 'purchase-token', token])).digest('base64url');
  return { start, stop, call, web, bearer, putReceipt, putVoid, markFullyRefunded, lookupStatus, state, googleToken, readJournal, tokenKey,
    holdRequest: (operation, token) => fs.writeFileSync(mockFile + '.hold', `${operation}:${token}`),
    requestWaiting: () => fs.existsSync(mockFile + '.waiting'),
    releaseRequest: () => fs.rmSync(mockFile + '.hold', { force: true }), logs: () => logs };
}

test('Google Play pilot stays quiescent with the flag off or invalid push identity', async t => {
  const f = fixture(t);
  await f.start('0');
  assert.equal((await f.call('/api/config', { headers: f.bearer('ana') })).body.billing, undefined);
  assert.equal((await f.call(BASE, { headers: f.bearer('ana') })).status, 404);
  assert.equal((await f.call(BASE + '/rtdn', { body: {} })).status, 404);
  assert.deepEqual(f.state().calls, []);
  await f.stop();
  await f.start('1', { GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT: '' });
  assert.equal((await f.call('/api/health')).status, 200);
  assert.equal((await f.call(BASE, { headers: f.bearer('ana') })).status, 404);
  assert.equal((await f.call('/api/config', { headers: f.bearer('ana') })).body.billing, undefined);
  assert.match(f.logs(), /Google Play pilot configuration is invalid/);
  assert.deepEqual(f.state().calls, []);
});

test('the live pilot has isolated auth, recovers consumption on restart, and removes account linkage while disabled', async t => {
  const f = fixture(t);
  await f.start('1');
  const native = f.bearer('ana');
  const cookie = f.web('ana');
  const admin = f.web('admin');
  const config = (headers = {}) => f.call('/api/config', { headers });
  const catalog = (headers = native) => f.call(BASE, { headers });
  const submit = (token, headers = native) => f.call(BASE + '/purchases', { headers, body: { productId: PRODUCT, purchaseToken: token } });
  const available = () => f.call('/api/buddy', { headers: native }).then(reply => reply.body.credits);
  assert.equal((await f.call('/api/admin/buddy/access', { headers: admin, body: { userId: 'ana', plan: 'buddy', credits: 0 } })).status, 200);
  assert.equal((await config()).body.billing, undefined);
  assert.equal((await config(cookie)).body.billing, undefined);
  assert.equal((await config(f.bearer('ana', 'c'))).body.billing, undefined);
  assert.equal((await config(f.bearer('caio'))).body.billing, undefined);
  assert.deepEqual((await config(native)).body.billing, { googlePlayStorePilot: true });
  assert.equal((await catalog(cookie)).status, 404);
  assert.equal((await catalog(f.bearer('caio'))).status, 404);
  const eligible = (await catalog()).body;
  assert.deepEqual(eligible.products, [{ productId: PRODUCT, credits: 7 }]);
  assert.equal(eligible.testOnly, true);

  const foreign = { Origin: 'https://foreign.example', 'Sec-Fetch-Site': 'cross-site' };
  assert.equal((await submit('fixture-token-start', { ...cookie, ...foreign })).body.code, 'origin-mismatch');
  assert.equal((await f.call(BASE + '/rtdn', { headers: { ...cookie, ...foreign }, body: {} })).body.code, 'store-push-unauthorized');
  assert.equal((await f.call(BASE + '/rtdn', { headers: { ...native, ...foreign }, body: {} })).body.code, 'store-push-unauthorized');
  assert.deepEqual(f.state().calls, []);

  const first = 'fixture-token-start';
  const order = 'GPA.1111-1111-1111';
  f.putReceipt(first, eligible.obfuscatedAccountId, order, { failConsume: true });
  assert.equal((await submit(first, { ...native, ...foreign })).status, 503);
  assert.equal(await available(), 7);
  assert.deepEqual(f.state().calls, ['oauth', 'lookup', 'consume']);
  assert.equal(f.readJournal().byToken(f.tokenKey(first)).status, 'settling');
  await f.stop();
  await f.start('1');
  for (let attempt = 0; attempt < 50 && f.readJournal().byToken(f.tokenKey(first)).status !== 'granted'; attempt++) await delay(20);
  assert.equal(f.readJournal().byToken(f.tokenKey(first)).status, 'granted');
  assert.equal(f.state().calls.filter(call => call === 'consume').length, 2);
  assert.deepEqual((await submit(first)).body, { status: 'granted', credits: 7 });
  assert.equal(await available(), 7);

  const note = { subscription: SUBSCRIPTION, message: { messageId: 'fixture-void-1', data: Buffer.from(JSON.stringify({ packageName: PACKAGE,
    voidedPurchaseNotification: { purchaseToken: first, orderId: order, productType: 2, refundType: 1 } })).toString('base64') } };
  assert.equal((await f.call(BASE + '/rtdn', { headers: { ...foreign, Authorization: `Bearer ${f.googleToken({ aud: 'another' })}` }, body: note })).status, 401);
  const push = { ...foreign, Authorization: `Bearer ${f.googleToken()}` };
  assert.equal((await f.call(BASE + '/rtdn', { headers: push, body: { ...note, subscription: 'projects/bad/subscriptions/other' } })).status, 400);
  assert.equal((await f.call(BASE + '/rtdn', { headers: push, body: note })).status, 200);
  assert.equal(await available(), 0);
  assert.deepEqual((await submit(first)).body, { status: 'revoked' });

  const second = 'fixture-token-account-delete';
  f.putReceipt(second, eligible.obfuscatedAccountId, 'GPA.1111-1111-1112');
  assert.deepEqual((await submit(second)).body, { status: 'granted', credits: 7 });
  assert.equal(await available(), 7);
  await f.stop();
  await f.start('0');
  const before = f.state().calls;
  assert.equal((await f.call('/api/admin/user/delete', { headers: admin, body: { id: 'ana' } })).status, 200);
  const tombstone = f.readJournal().byToken(f.tokenKey(second));
  assert.deepEqual(Object.keys(tombstone).sort(), ['orderKey', 'status', 'tokenKey']);
  assert.equal(tombstone.status, 'revoked');
  assert.deepEqual(f.state().calls, before);
  assert.ok(!before.includes('blocked'));
  assert.equal((await f.call('/api/me', { headers: native })).status, 401);
});

test('a paired Play account recovers its closed purchase over HTTP after restarting with Publisher unavailable', async t => {
  const f = fixture(t);
  await f.start('1', { GOOGLE_PLAY_STORE_ACCOUNTS: 'ana,caio' });
  const headers = f.bearer('ana');
  assert.equal((await f.call('/api/admin/buddy/access', { headers: f.web('admin'),
    body: { userId: 'ana', plan: 'buddy', credits: 0 } })).status, 200);
  const { body: offer } = await f.call(BASE, { headers });
  const token = 'fixture-closed-response-lost';
  f.putReceipt(token, offer.obfuscatedAccountId, 'GPA.9999-1111-1111');
  const submit = (session = headers) => f.call(BASE + '/purchases', { headers: session,
    body: { productId: PRODUCT, purchaseToken: token } });
  const balance = () => f.call('/api/buddy', { headers }).then(reply => reply.body.credits);
  const granted = { status: 200, body: { status: 'granted', credits: 7 } };
  assert.deepEqual(await submit(), granted);
  assert.equal(await balance(), 7);
  const journal = () => f.readJournal().byToken(f.tokenKey(token));
  const settled = journal();
  assert.equal(settled.status, 'granted');
  assert.equal(Object.hasOwn(settled, 'token'), false);

  await f.stop();
  f.lookupStatus(503);
  await f.start('1', { GOOGLE_PLAY_STORE_ACCOUNTS: 'ana,caio' });
  assert.deepEqual(await submit(), granted);
  assert.equal((await submit(f.web('ana'))).status, 404);
  assert.equal((await submit(f.bearer('caio'))).status, 400);
  assert.equal(await balance(), 7);
  assert.deepEqual(journal(), settled);

  f.lookupStatus(404);
  assert.equal((await submit()).status, 503);
  f.lookupStatus(null);
  f.markFullyRefunded(token);
  assert.deepEqual((await submit()).body, { status: 'revoked' });
  assert.equal(await balance(), 0);
  assert.equal(f.state().calls.filter(call => call === 'consume').length, 1);
});

for (const operation of ['lookup', 'consume']) {
  test(`an authenticated cancellation survives a concurrent Play ${operation} and the API restart`, async t => {
    const f = fixture(t);
    await f.start('1');
    const headers = f.bearer('ana');
    assert.equal((await f.call('/api/admin/buddy/access', { headers: f.web('admin'),
      body: { userId: 'ana', plan: 'buddy', credits: 0 } })).status, 200);
    const { body: offer } = await f.call(BASE, { headers });
    const token = 'fixture-bound-while-cancellation-arrives';
    const order = 'GPA.1111-1111-1125';
    const record = () => f.readJournal().byToken(f.tokenKey(token));
    const balance = () => f.call('/api/buddy', { headers }).then(reply => reply.body.credits);
    const submit = () => f.call(BASE + '/purchases', { headers, body: { productId: PRODUCT, purchaseToken: token } });
    const messageId = 'fixture-concurrent-cancellation';
    const cancel = (sku = PRODUCT, jwt = f.googleToken()) => f.call(BASE + '/rtdn', {
      headers: { Authorization: `Bearer ${jwt}` },
      body: { subscription: SUBSCRIPTION, message: { messageId, data: Buffer.from(JSON.stringify({ packageName: PACKAGE,
        oneTimeProductNotification: { notificationType: 2, purchaseToken: token, sku } })).toString('base64') } },
    });
    f.putReceipt(token, offer.obfuscatedAccountId, order, { purchaseState: 'PENDING' });
    assert.deepEqual(await submit(), { status: 202, body: { status: 'pending' } });
    assert.equal(await balance(), 0);
    f.putReceipt(token, offer.obfuscatedAccountId, order);
    f.holdRequest(operation, token);
    const inFlight = submit();
    let delivered;
    try {
      await eventually(f.requestWaiting);
      assert.equal((await cancel(PRODUCT, f.googleToken({ aud: 'wrong-audience' }))).status, 401);
      await cancel('different.sku');
      assert.equal(record().cancellationPending, undefined);
      assert.equal((await cancel()).status, 503);
      assert.equal(record().cancellationPending, true);
      assert.equal(f.readJournal().noticeSeen(messageId), false);
    } finally {
      f.releaseRequest();
      delivered = await inFlight;
    }
    assert.equal(delivered.status, 503);
    assert.equal(record().status, operation === 'lookup' ? 'pending' : 'settling');
    assert.equal(record().token, token);
    assert.equal(record().cancellationPending, true);
    assert.equal(await balance(), operation === 'lookup' ? 0 : 7);

    await f.stop();
    f.putReceipt(token, offer.obfuscatedAccountId, order, { purchaseState: 'CANCELLED' });
    await f.start('0');
    await eventually(() => record().status === 'revoked' && !record().revocationPending);
    assert.equal(Object.hasOwn(record(), 'token'), false);
    assert.equal(await balance(), 0);
    assert.equal((await cancel()).status, 200);
    assert.equal(await balance(), 0);
    assert.equal(f.state().calls.filter(call => call === 'consume').length, operation === 'lookup' ? 0 : 1);
    assert.equal(f.state().calls.includes('blocked'), false);
  });
}

test('the paused startup job recovers a missed void with configured credentials and no product lookup', async t => {
  const f = fixture(t);
  await f.start('1');
  const headers = f.bearer('ana');
  assert.equal((await f.call('/api/admin/buddy/access', { headers: f.web('admin'),
    body: { userId: 'ana', plan: 'buddy', credits: 0 } })).status, 200);
  const { body: offer } = await f.call(BASE, { headers });
  const token = 'fixture-consumed-before-void';
  const order = 'GPA.1111-1111-1119';
  const submit = () => f.call(BASE + '/purchases', { headers, body: { productId: PRODUCT, purchaseToken: token } });
  const balance = () => f.call('/api/buddy', { headers }).then(reply => reply.body.credits);
  f.putReceipt(token, offer.obfuscatedAccountId, order);
  assert.deepEqual((await submit()).body, { status: 'granted', credits: 7 });
  assert.equal(await balance(), 7);
  const record = () => f.readJournal().byToken(f.tokenKey(token));
  assert.equal(Object.hasOwn(record(), 'token'), false);
  await f.stop();
  f.putVoid(token, order);
  await f.start('0', { GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT: '' });
  assert.equal((await f.call(BASE + '/rtdn', { body: {} })).status, 404);
  assert.equal(await balance(), 7);
  assert.match(f.logs(), /Google Play pilot configuration is invalid/);
  await f.stop();
  await f.start('0');
  for (let attempt = 0; attempt < 50 && (record().status !== 'revoked' || record().revocationPending); attempt++) await delay(20);
  assert.equal(record().status, 'revoked');
  assert.equal(record().revocationPending, false);
  assert.equal(await balance(), 0);
  assert.equal((await submit()).status, 404);
  assert.deepEqual(f.state().calls, ['oauth', 'lookup', 'consume', 'oauth', 'voided']);
});

for (const [configuration, flag, extra] of [
  ['sales paused', '0', {}],
  ['an empty catalog', '1', { GOOGLE_PLAY_STORE_PRODUCTS: '[]' }],
  ['an empty allowlist', '1', { GOOGLE_PLAY_STORE_ACCOUNTS: '' }],
  ['a customer removed from the allowlist', '1', { GOOGLE_PLAY_STORE_ACCOUNTS: 'caio' }],
]) {
  test(`authenticated Play cancellation retries a linked grant with ${configuration}`, async t => {
    const f = fixture(t);
    await f.start('1');
    const headers = f.bearer('ana');
    assert.equal((await f.call('/api/admin/buddy/access', { headers: f.web('admin'),
      body: { userId: 'ana', plan: 'buddy', credits: 0 } })).status, 200);
    const { body: offer } = await f.call(BASE, { headers });
    const token = 'fixture-delayed-cancellation';
    const otherToken = 'fixture-unrelated-paid';
    const newToken = 'fixture-not-yet-delivered';
    const submit = purchaseToken => f.call(BASE + '/purchases', { headers, body: { productId: PRODUCT, purchaseToken } });
    const balance = () => f.call('/api/buddy', { headers }).then(reply => reply.body.credits);
    f.putReceipt(token, offer.obfuscatedAccountId, 'GPA.1111-1111-1120');
    f.putReceipt(otherToken, offer.obfuscatedAccountId, 'GPA.1111-1111-1121');
    f.putReceipt(newToken, offer.obfuscatedAccountId, 'GPA.1111-1111-1122');
    assert.equal((await submit(token)).body.status, 'granted');
    assert.equal((await submit(otherToken)).body.status, 'granted');
    assert.equal(await balance(), 14);

    const notify = (messageId, purchaseToken, notificationType) => f.call(BASE + '/rtdn', {
      headers: { Authorization: `Bearer ${f.googleToken()}` },
      body: { subscription: SUBSCRIPTION, message: { messageId, data: Buffer.from(JSON.stringify({ packageName: PACKAGE,
        oneTimeProductNotification: { notificationType, purchaseToken, sku: PRODUCT } })).toString('base64') } },
    });
    const messageId = 'fixture-cancel-delayed-1';
    const cancel = () => notify(messageId, token, 2);
    const purchase = () => f.readJournal().byToken(f.tokenKey(token));
    assert.equal((await cancel()).status, 503);
    assert.equal(f.readJournal().noticeSeen(messageId), false);
    assert.equal(purchase().token, token);

    await f.stop();
    await f.start(flag, extra);
    assert.equal((await f.call('/api/config', { headers })).body.billing, undefined);
    assert.equal((await f.call(BASE, { headers })).status, 404);
    assert.equal((await submit(newToken)).status, 404);
    assert.equal((await notify('fixture-new-purchase', newToken, 1)).status, 200);
    assert.equal(f.readJournal().byToken(f.tokenKey(newToken)), undefined);
    assert.equal((await cancel()).status, 503);
    assert.equal(f.readJournal().noticeSeen(messageId), false);
    assert.equal(await balance(), 14);

    if (flag === '0') {
      await f.stop();
      f.markFullyRefunded(token);
      await f.start(flag, extra);
      for (let attempt = 0; attempt < 50 && (purchase().status !== 'revoked' || purchase().revocationPending); attempt++) await delay(20);
      assert.equal(purchase().status, 'revoked');
      assert.equal(purchase().revocationPending, false);
      assert.equal(purchase().token, undefined);
      assert.equal(await balance(), 7);
      assert.equal(f.readJournal().noticeSeen(messageId), false);
    } else {
      f.markFullyRefunded(token);
    }
    assert.equal((await cancel()).status, 200);
    assert.equal(f.readJournal().noticeSeen(messageId), true);
    assert.equal(purchase().status, 'revoked');
    assert.equal(f.readJournal().byToken(f.tokenKey(otherToken)).status, 'granted');
    assert.equal(await balance(), 7);
    const lookups = f.state().calls.filter(call => call === 'lookup').length;
    assert.equal((await cancel()).status, 200);
    assert.equal(await balance(), 7);
    assert.equal(f.state().calls.filter(call => call === 'lookup').length, lookups);
    assert.equal(f.state().calls.filter(call => call === 'consume').length, 2);
    assert.ok(!f.state().calls.includes('blocked'));
  });
}
