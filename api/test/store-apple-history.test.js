import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { APIError, APIException } from '@apple/app-store-server-library';
import { createAppleHistoryRecovery } from '../billing/store-apple-history.js';
import { deriveKey, open } from '../integrations/crypto.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-01T10:00:00Z');
const BUNDLE = 'com.budboost.fixture';
const page = (items = [], next) => ({ notificationHistory: items.map(signedPayload => ({ signedPayload })),
  hasMore: !!next, ...(next && { paginationToken: next }) });

function setup(t, clientImpl = () => page()) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-apple-history-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const secret = randomBytes(32).toString('hex');
  const file = path.join(folder, 'billing', 'apple-history', `${BUNDLE}.enc`);
  let time = NOW;
  const calls = [];
  const delivered = [];
  const options = { bundleId: BUNDLE, dataDir: folder, secret, now: () => time,
    replayNotification: payload => { delivered.push(payload); } };
  const create = overrides => createAppleHistoryRecovery({ ...options,
    client: { async getNotificationHistory(token, window) {
      calls.push({ token, ...window });
      return clientImpl(token, window);
    } }, ...overrides });
  const rawState = () => fs.readFileSync(file, 'utf8');
  const state = () => JSON.parse(open(deriveKey(`budboost-apple-history:${secret}`), rawState(), `budboost-apple-history:v1:${BUNDLE}`));
  return { create, options, calls, delivered, rawState, state, file, setTime: next => { time = next; } };
}

test('the API credentials are optional as a group and the SDK transport stays in Sandbox', async t => {
  const f = setup(t);
  const disabled = createAppleHistoryRecovery(f.options);
  assert.deepEqual(await disabled.run(), { enabled: false });
  assert.equal(disabled.lookupTransaction, undefined);
  const keyId = 'SYNTHETIC1';
  const issuer = '9280e87a-ae91-4880-897b-f8aa89535139';
  const env = { APPLE_STORE_KEY_ID: keyId, APPLE_STORE_ISSUER_ID: issuer };
  assert.throws(() => createAppleHistoryRecovery({ ...f.options, env }), /^Error: Apple history credentials are invalid$/);
  env.APPLE_STORE_PRIVATE_KEY = 'personal data fixture';
  assert.throws(() => createAppleHistoryRecovery({ ...f.options, env }), /^Error: Apple history credentials are invalid$/);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  env.APPLE_STORE_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).replaceAll('\n', '\\n');
  let historyRequests = 0;
  let transactionRequests = 0;
  t.mock.method(globalThis, 'fetch', async (url, args) => {
    assert.equal(url.origin, 'https://api.storekit-sandbox.apple.com');
    assert.equal(url.search, '');
    assert.equal(args.redirect, 'error');
    assert.ok(args.signal instanceof AbortSignal);
    assert.ok(args.headers.Authorization.startsWith('Bearer '));
    if (url.pathname === '/inApps/v1/transactions/2000000200000001') {
      transactionRequests++;
      assert.equal(args.method, 'GET');
      assert.equal(args.body, undefined);
      return Response.json({ signedTransactionInfo: 'fixture.payload.signature' });
    }
    historyRequests++;
    assert.equal(url.pathname, '/inApps/v1/notifications/history');
    assert.equal(args.method, 'POST');
    assert.deepEqual(Object.keys(JSON.parse(args.body)), ['startDate', 'endDate']);
    return Response.json(page());
  });
  const sdk = createAppleHistoryRecovery({ ...f.options, env });
  assert.deepEqual(await sdk.lookupTransaction('2000000200000001'), { signedTransactionInfo: 'fixture.payload.signature' });
  const result = await sdk.run();
  assert.equal(result.enabled, true);
  assert.equal(result.providerUnavailable, false);
  assert.equal(historyRequests, 6);
  assert.equal(transactionRequests, 1);
});

test('pagination resumes the exact bounds and token after restart and later windows overlap', async t => {
  const f = setup(t, (token, { startDate }) => {
    if (startDate !== NOW - 30 * DAY + MINUTE) return page(['from-overlap']);
    if (!token) return page(['signed-fixture-1'], 'continuation-fixture-1');
    if (token === 'continuation-fixture-1') return page(['signed-fixture-2'], 'continuation-fixture-2');
    return page(['signed-fixture-3']);
  });
  const first = await f.create({ maxPages: 2 }).run();
  assert.equal(first.pages, 2);
  assert.equal(first.backlog, true);
  assert.equal(first.scannedThrough, null);
  assert.deepEqual(f.delivered, ['signed-fixture-1', 'signed-fixture-2']);
  const second = await f.create({ maxPages: 2 }).run();
  assert.equal(second.pages, 2);
  assert.deepEqual(f.delivered, ['signed-fixture-1', 'signed-fixture-2', 'signed-fixture-3', 'from-overlap']);
  const [initial, secondCall, third, nextWindow] = f.calls;
  assert.equal(initial.token, null);
  assert.deepEqual(secondCall, { ...initial, token: 'continuation-fixture-1' });
  assert.deepEqual(third, { ...initial, token: 'continuation-fixture-2' });
  assert.equal(nextWindow.startDate, initial.endDate - HOUR);
  assert.equal(nextWindow.endDate, initial.endDate + DAY);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.ok(!f.rawState().includes('continuation-fixture'));
  assert.ok(!JSON.stringify(f.state()).includes('signed-fixture'));
});

test('a permanent rejection is visible and transient errors retry the window without blocking the next items', async t => {
  let firstWindow;
  let healthy = false;
  const f = setup(t, (_, { startDate, endDate }) => {
    firstWindow ??= { startDate, endDate };
    return startDate >= firstWindow.startDate && endDate === firstWindow.endDate
      ? page(['rejected-permanently', 'retry-wallet', 'accepted-after-errors', null]) : page();
  });
  const replayNotification = payload => {
    if (payload === 'rejected-permanently') throw Object.assign(new Error('private fixture payload'), { permanent: true });
    if (payload === 'retry-wallet' && !healthy) throw new Error('temporary fixture error contains private data');
    f.delivered.push(payload);
  };
  const first = await f.create({ maxPages: 2, replayNotification }).run();
  assert.equal(first.invalid, 2);
  assert.equal(first.deferred, 1);
  assert.equal(first.retries, 1);
  assert.equal(first.incomplete, true);
  assert.deepEqual(f.delivered, ['accepted-after-errors']);
  assert.ok(f.calls[1].endDate > f.calls[0].endDate);
  healthy = true;
  f.setTime(NOW + 5 * MINUTE);
  const next = await f.create({ maxPages: 2, replayNotification }).run();
  assert.equal(next.retries, 0);
  assert.equal(next.invalidObservations, 4);
  assert.ok(f.delivered.includes('retry-wallet'));
  assert.ok(!JSON.stringify(f.state()).includes('retry-wallet'));
  assert.ok(!JSON.stringify(next).includes('private fixture payload'));
});

test('a temporary fetch error preserves the cursor, and an expired token restarts its unchanged window', async t => {
  let pendingFailure = 'network';
  const f = setup(t, token => {
    if (!token) return page(['first'], 'next-token');
    if (pendingFailure === 'network') throw new Error('fixture with sensitive upstream response');
    if (pendingFailure === 'expired') {
      pendingFailure = null;
      throw new APIException(400, APIError.PAGINATION_TOKEN_EXPIRED);
    }
    return page(['last']);
  });
  assert.equal((await f.create({ maxPages: 2 }).run()).providerUnavailable, true);
  assert.equal(f.state().scan.token, 'next-token');
  pendingFailure = 'expired';
  assert.equal((await f.create({ maxPages: 2 }).run()).pages, 1);
  await f.create({ maxPages: 2 }).run();
  const [first, lost, expired, replayNext, resumed] = f.calls;
  assert.deepEqual(lost, { ...first, token: 'next-token' });
  assert.deepEqual(expired, lost);
  assert.deepEqual(replayNext, first);
  assert.deepEqual(resumed, lost);
  assert.deepEqual(f.delivered.slice(0, 3), ['first', 'first', 'last']);
});

test('no coverage is claimed for a cursor outside the 30-day Sandbox window', async t => {
  const f = setup(t);
  await f.create({ maxPages: 2 }).run();
  const previous = f.state().scannedThrough;
  f.setTime(NOW + 45 * DAY);
  const resumed = await f.create({ maxPages: 2 }).run();
  const floor = NOW + 15 * DAY + MINUTE;
  assert.deepEqual(resumed.retentionGap, { earliest: previous, latest: floor });
  assert.equal(f.calls[2].startDate, floor);
  assert.equal(resumed.incomplete, true);
  assert.equal(resumed.firstRequested, NOW - 30 * DAY + MINUTE);
  assert.deepEqual((await f.create({ maxPages: 2 }).run()).retentionGap, resumed.retentionGap);
});

test('a stale retry window that ages out is reported independently of forward scanning', async t => {
  let allowRetry = false;
  const failedUntil = NOW - 29 * DAY + MINUTE;
  const f = setup(t, (_, window) => window.endDate === failedUntil ? page(['pending-fixture']) : page());
  const replayNotification = () => { if (!allowRetry) throw new Error('unavailable'); };
  await f.create({ maxPages: 2, replayNotification }).run();
  assert.equal(f.state().retries.length, 1);
  for (let i = 0; i < 6; i++) await f.create({ replayNotification }).run();
  assert.equal(f.state().scannedThrough, NOW - 2 * MINUTE);
  allowRetry = true;
  f.setTime(NOW + 2 * DAY);
  const resumed = await f.create({ replayNotification }).run();
  assert.equal(resumed.retries, 0);
  assert.deepEqual(resumed.retentionGap, { earliest: NOW - 30 * DAY + MINUTE, latest: failedUntil });
  assert.equal(resumed.incomplete, true);
});

test('Apple may enforce a stricter boundary, which is recorded as a gap and rechecked', async t => {
  let rejectCutoff = true;
  const f = setup(t, () => {
    if (rejectCutoff) {
      rejectCutoff = false;
      throw new APIException(400, APIError.START_DATE_TOO_FAR_IN_PAST);
    }
    return page();
  });
  const state = await f.create({ maxPages: 2 }).run();
  assert.equal(state.pages, 1);
  assert.equal(state.providerUnavailable, false);
  assert.deepEqual(state.retentionGap, { earliest: NOW - 30 * DAY + MINUTE, latest: NOW - 30 * DAY + 5 * MINUTE });
  assert.equal(f.calls[1].startDate, state.retentionGap.latest);
});

test('parallel triggers share the same run, and a malformed page cannot silently advance it', async t => {
  let send;
  const f = setup(t, () => new Promise(resolve => { send = resolve; }));
  const history = f.create({ maxPages: 2 });
  const first = history.run();
  assert.equal(first, history.run());
  send({ hasMore: true, notificationHistory: [{ signedPayload: 'unverified' }] });
  const result = await first;
  assert.equal(result.providerUnavailable, true);
  assert.equal(result.scannedThrough, null);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.delivered, []);
});
