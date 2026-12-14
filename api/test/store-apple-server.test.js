import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

const BUNDLE = 'com.budboost.fixture';
const ORIGIN = 'https://budboost.example';
const PRODUCT = 'buddy.credits.fixture';
const BASE = '/api/billing/store/apple';

// The app's HTTP routes, persistent wallet and SDK transport run against an isolated fixture.
const preload = `
  import { createHmac } from 'node:crypto';
  import fs from 'node:fs';
  import http from 'node:http';
  import { createRequire } from 'node:module';
  const { SignedDataVerifier, VerificationException, VerificationStatus } =
    createRequire(process.cwd() + '/package.json')('@apple/app-store-server-library');
  const verify = input => {
    const [header, payload, signature] = input.split('.');
    const expected = createHmac('sha256', process.env.TEST_APPLE_SIGNING).update(header + '.' + payload).digest('base64url');
    if (signature !== expected) throw new VerificationException(VerificationStatus.VERIFICATION_FAILURE);
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  };
  SignedDataVerifier.prototype.verifyAndDecodeTransaction = verify;
  SignedDataVerifier.prototype.verifyAndDecodeNotification = verify;
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, callback) { return listen.call(this, port, '127.0.0.1', callback); };
  let historyNotice = process.env.TEST_APPLE_HISTORY_NOTICE;
  let historyRequests = 0;
  let historyThrough;
  let reconcileHistory;
  const historyWarnings = [];
  const schedule = globalThis.setInterval;
  globalThis.setInterval = (callback, delay, ...args) => {
    if (callback.name === 'recoverAppleNotices') reconcileHistory = callback;
    return schedule(callback, delay, ...args);
  };
  const error = console.error;
  console.error = (...args) => {
    if (String(args[0]).includes('Apple store pilot notification history')) historyWarnings.push(args.join(' '));
    error(...args);
  };
  process.on('message', async message => {
    if (message !== 'reconcile-apple-history') return;
    await reconcileHistory();
    process.send({ historyRequests, historyThrough, historyWarnings });
  });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin === 'https://api.storekit-sandbox.apple.com') {
      if (url.pathname === '/inApps/v1/notifications/history' && options.method === 'POST') {
        historyRequests++;
        historyThrough = JSON.parse(options.body).endDate;
        const notificationHistory = historyNotice ? [{ signedPayload: historyNotice }] : [];
        historyNotice = undefined;
        return Response.json({ notificationHistory, hasMore: false });
      }
      const target = /^\\/inApps\\/v1\\/transactions\\/(\\d+)$/.exec(url.pathname);
      if (target && options.method === 'GET') {
        const receipts = JSON.parse(fs.readFileSync(process.env.TEST_APPLE_RECEIPTS, 'utf8'));
        const signedTransactionInfo = receipts[target[1]];
        return signedTransactionInfo ? Response.json({ signedTransactionInfo }) : new Response(null, { status: 503 });
      }
    }
    throw new Error('Outbound call blocked by StoreKit fixture');
  };
`;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-apple-http-'));
  const secret = randomBytes(32).toString('hex');
  const signing = randomBytes(32).toString('hex');
  const privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  const script = path.join(dir, 'preload.mjs');
  const receipts = path.join(dir, 'receipts.json');
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [
    { id: 'admin', name: 'Admin', admin: true }, { id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }
  ], creds: [], invites: [], subs: [] }));
  fs.writeFileSync(script, preload);
  fs.writeFileSync(receipts, '{}');
  let child, closed, address;
  async function stop() {
    if (!child) return;
    child.kill();
    await closed;
    child = null;
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function start(overrides = {}) {
    await stop();
    child = spawn(process.execPath, ['--import', script, 'server.js'], { cwd: new URL('../', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {
        PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.example', BUDDY_ENABLED: '1', OPENAI_API_KEY: 'fixture-not-used',
        TEST_APPLE_SIGNING: signing, TEST_APPLE_RECEIPTS: receipts, APPLE_STORE_PILOT: '1', APPLE_STORE_BUNDLE_ID: BUNDLE,
        APPLE_STORE_ACCOUNTS: 'alice,bob', APPLE_STORE_PRODUCTS: JSON.stringify([{ productId: PRODUCT, credits: 24 }]),
        APPLE_STORE_ISSUER_ID: randomUUID(), APPLE_STORE_KEY_ID: 'SYNTHETIC1', APPLE_STORE_PRIVATE_KEY: privateKey, ...overrides
      } });
    closed = once(child, 'close');
    let logs = '';
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
    address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  }
  const hmac = (key, input) => createHmac('sha256', key).update(input).digest('base64url');
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
  const sign = data => {
    const value = `${encode({ alg: 'HS256' })}.${encode(data)}`;
    return `${value}.${hmac(signing, value)}`;
  };
  async function call(endpoint, { uid = 'alice', kind = 'b', body } = {}) {
    const payload = `${uid}:${Date.now() + 60_000}:0:${kind}`;
    const credential = `${payload}.${hmac(secret, payload)}`;
    const auth = !uid ? {} : kind === 'c' ? { Cookie: `__Host-gymsid=${credential}` } : { Authorization: `Bearer ${credential}` };
    const res = await fetch(address + endpoint, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5_000),
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...auth }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  async function reconcileHistory() {
    const response = once(child, 'message', { signal: AbortSignal.timeout(5000) });
    child.send('reconcile-apple-history');
    return (await response)[0];
  }
  return { start, call, sign, reconcileHistory, confirm: receipt => call(`${BASE}/purchase`, { body: { signedTransactionInfo: receipt } }),
    setProvider: lookup => fs.writeFileSync(receipts, JSON.stringify(lookup)) };
}

test('the HTTP API resumes a verified StoreKit receipt after pause and restart, using its original quote', async t => {
  const f = setup(t);
  await f.start();
  const access = await f.call('/api/admin/buddy/access', { uid: 'admin', kind: 'c', body: { userId: 'alice', plan: 'buddy', credits: 0 } });
  assert.equal(access.status, 200);
  const original = await f.call(`${BASE}/products`);
  assert.equal(original.status, 200);
  const { appAccountToken } = original.body;
  const now = Date.now();
  const purchase = (id, fields) => f.sign({ transactionId: id, originalTransactionId: id, bundleId: BUNDLE, environment: 'Sandbox',
    productId: PRODUCT, appAccountToken, quantity: 1, type: 'Consumable', purchaseDate: now - 60_000, signedDate: now, ...fields });
  const purchased = '210000020000001';
  const refunded = '210000020000002';
  for (const id of [purchased, refunded]) assert.equal((await f.confirm(purchase(id))).status, 503);
  const balance = async () => (await f.call('/api/buddy')).body.credits;
  assert.equal(await balance(), 0);

  await f.start({ APPLE_STORE_PRODUCTS: JSON.stringify([{ productId: 'another.product', credits: 8 }]) });
  assert.deepEqual((await f.call(`${BASE}/products`)).body.recoveryProductIds, [PRODUCT]);
  assert.equal((await f.confirm(purchase(purchased))).status, 503);

  await f.start({ APPLE_STORE_PILOT: '0', APPLE_STORE_PRODUCTS: '[]' });
  assert.equal((await f.call('/api/config')).body.billing.appleStorePilot, true);
  const paused = await f.call(`${BASE}/products`);
  assert.deepEqual(paused.body, { mode: 'sandbox', appAccountToken, products: [], recoveryProductIds: [PRODUCT] });
  assert.equal((await f.call(`${BASE}/products`, { uid: 'bob' })).status, 404);
  assert.equal((await f.confirm(purchase('210000020000003'))).status, 404);
  assert.equal(await balance(), 0);

  const refundDate = now - 10_000;
  const full = purchase(refunded, { revocationDate: refundDate, revocationType: 'REFUND_FULL', revocationPercentage: 100_000 });
  const signedPayload = f.sign({ version: '2.0', notificationType: 'REFUND', notificationUUID: randomUUID(), signedDate: now,
    data: { bundleId: BUNDLE, environment: 'Sandbox', signedTransactionInfo: full } });
  for (let i = 0; i < 2; i++) assert.equal((await f.call(`${BASE}/notifications`, { uid: null, body: { signedPayload } })).status, 200);
  assert.deepEqual(await f.confirm(purchase(refunded)), { status: 200, body: { status: 'revoked' } });
  f.setProvider({ [purchased]: purchase(purchased, { revocationDate: refundDate, revocationType: 'REFUND_PRORATED', revocationPercentage: 25_000 }) });
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.confirm(purchase(purchased)), { status: 200, body: { status: 'granted' } });
  assert.equal(await balance(), 18);
});

test('Apple history still alerts on a rejected notice after restart while an ordinary backlog stays quiet', async t => {
  const f = setup(t);
  const alert = 'billing: Apple store pilot notification history needs attention';
  await f.start();
  const clean = await f.reconcileHistory();
  assert.ok(clean.historyRequests > 0);
  assert.ok(clean.historyThrough < Date.now() - 24 * 60 * 60_000);
  assert.deepEqual(clean.historyWarnings, []);

  await f.start({ TEST_APPLE_HISTORY_NOTICE: 'fixture.history.invalid-signature' });
  const rejected = await f.reconcileHistory();
  assert.ok(rejected.historyRequests > 0);
  assert.ok(rejected.historyWarnings.includes(alert));

  await f.start();
  const afterRestart = await f.reconcileHistory();
  assert.ok(afterRestart.historyRequests > 0);
  assert.deepEqual([...new Set(afterRestart.historyWarnings)], [alert]);
});
