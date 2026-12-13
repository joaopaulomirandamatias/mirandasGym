import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgressEmailTransport } from '../coach/buddy/progress-email-transport.js';

const apiKey = 'fixture-server-credential';
const from = 'BudBoost <resumos@example.test>';
const message = { to: 'aluno@example.test', subject: 'Seu resumo semanal', text: 'Abra seu resumo no BudBoost.\n' };
const id = 'a2c28846-eba7-407d-a5fb-6d3d7f9d1f08';
const transport = (fetchImpl, options = {}) => createProgressEmailTransport({ apiKey, from, fetchImpl, ...options });
const json = (body, status, headers) => Response.json(body, { status, headers });

test('sends one plain-text message per attempt to the fixed Resend endpoint and preserves the idempotency key', async () => {
  const calls = [];
  const send = transport(async (...args) => {
    calls.push(args);
    return json({ id }, 201);
  });
  const request = { ...message, idempotencyKey: 'buddy-summary/1', endpoint: 'https://other.example.test' };
  assert.deepEqual(await send(request), { outcome: 'sent', messageId: id });
  assert.deepEqual(await send(request), { outcome: 'sent', messageId: id });
  assert.equal(calls.length, 2);
  for (const [url, options] of calls) {
    const headers = new Headers(options.headers);
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(headers.get('authorization'), `Bearer ${apiKey}`);
    assert.equal(headers.get('user-agent'), 'BudBoost');
    assert.equal(headers.get('idempotency-key'), request.idempotencyKey);
    assert.deepEqual(JSON.parse(options.body), { from, to: [message.to], subject: message.subject, text: message.text });
    assert.equal(options.signal.aborted, false);
  }
  assert.equal(calls[0][1].body, calls[1][1].body);
});

test('omits the key when absent and allows the documented maximum length', async () => {
  const keys = [];
  const send = transport(async (_url, options) => {
    keys.push(new Headers(options.headers).get('idempotency-key'));
    return json({ id }, 200);
  });
  await send(message);
  await send({ ...message, idempotencyKey: 'a'.repeat(256) });
  assert.deepEqual(keys, [null, 'a'.repeat(256)]);
});

test('uses the same opaque key in a tracked summary body and header on every attempt', async () => {
  const options = [];
  const send = transport(async (_url, request) => {
    options.push(request);
    return json({ id }, 200);
  });
  const idempotencyKey = 'ab'.repeat(32);
  const tracked = { ...message, idempotencyKey, trackReceipt: true };
  await send(tracked);
  await send(tracked);
  assert.equal(options[0].headers['idempotency-key'], idempotencyKey);
  assert.deepEqual(JSON.parse(options[0].body).tags, [{ name: 'buddy_progress_job', value: idempotencyKey }]);
  assert.equal(options[0].body, options[1].body);
  assert.deepEqual(await send({ ...message, trackReceipt: true }), { outcome: 'permanent', code: 'invalid-message' });
  assert.deepEqual(await send({ ...tracked, idempotencyKey: 'ordinary-key' }), { outcome: 'permanent', code: 'invalid-message' });
  assert.equal(options.length, 2);
});

test('rejects invalid configuration and malformed messages without calling the provider', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({ id }, 200); };
  for (const settings of [
    { apiKey: 'value\ninjected' }, { from: 'BudBoost\r\nBcc: <outra@example.test>' },
    { from: 'ordinary text' }, { timeoutMs: 0 }, { timeoutMs: 15_001 }
  ]) {
    assert.throws(() => transport(fetchImpl, settings), { message: 'Invalid Buddy email transport configuration.' });
  }
  const send = transport(fetchImpl);
  for (const fields of [
    { to: ['a@example.test', 'b@example.test'] }, { to: 'a@example.test,b@example.test' }, { to: 'a@example.test\n' },
    { subject: '\r\nBcc: a@example.test' }, { subject: ' ' }, { text: '' },
    { idempotencyKey: '' }, { idempotencyKey: 'abc\r\nX-Forwarded: untrusted' }, { idempotencyKey: 'a'.repeat(257) },
  ]) {
    assert.deepEqual(await send({ ...message, ...fields }), { outcome: 'permanent', code: 'invalid-message' });
  }
  assert.equal(calls, 0);
});

test('distinguishes rate limits, per-account quotas and the documented retry timing', async () => {
  const send = (...args) => transport(async () => json(...args))(message);
  assert.deepEqual(await send({ name: 'rate_limit_exceeded', message: 'provider details' }, 429, { 'Retry-After': '12' }),
    { outcome: 'rate-limited', code: 'rate-limit', httpStatus: 429, retryAfterMs: 12_000 });
  assert.deepEqual(await send({ name: 'rate_limit_exceeded' }, 429, { 'ratelimit-reset': '30' }),
    { outcome: 'rate-limited', code: 'rate-limit', httpStatus: 429, retryAfterMs: 30_000 });
  assert.deepEqual(await send({ name: 'daily_quota_exceeded' }, 429, { 'ratelimit-reset': '30' }),
    { outcome: 'rate-limited', code: 'daily-quota', httpStatus: 429 });
  assert.deepEqual(await send({ name: 'monthly_quota_exceeded' }, 429, { 'Retry-After': 'indefinite' }),
    { outcome: 'rate-limited', code: 'monthly-quota', httpStatus: 429 });
});

test('separates a pending idempotent request from the same key being reused for a different message', async () => {
  const send = async name => transport(async () => json({ name, message: apiKey }, 409))(message);
  assert.deepEqual(await send('concurrent_idempotent_requests'),
    { outcome: 'transient', code: 'idempotency-in-progress', httpStatus: 409 });
  assert.deepEqual(await send('invalid_idempotent_request'),
    { outcome: 'permanent', code: 'idempotency-conflict', httpStatus: 409 });
});

test('returns safe outcomes for redirects, HTTP error classes, and network failures', async () => {
  for (const httpStatus of [302, 400, 401, 403, 422]) {
    const send = transport(async () => json({ message: apiKey }, httpStatus));
    assert.deepEqual(await send(message), { outcome: 'permanent', code: 'provider-refused', httpStatus });
  }
  for (const httpStatus of [408, 425, 500, 503]) {
    const send = transport(async () => json({ message: apiKey }, httpStatus));
    assert.deepEqual(await send(message), { outcome: 'transient', code: 'provider-unavailable', httpStatus });
  }
  const send = transport(async () => { throw new Error(apiKey); });
  assert.deepEqual(await send(message), { outcome: 'transient', code: 'network' });
});

test('reports unconfirmed success instead of accepting an empty, invalid, or oversized response', async () => {
  for (const makeResponse of [
    () => new Response('not JSON', { status: 200 }),
    () => json({ id: apiKey }, 200),
    () => json({ id, large: 'a'.repeat(8192) }, 200)
  ]) {
    const send = transport(async () => makeResponse());
    assert.deepEqual(await send(message), { outcome: 'invalid-response', code: 'invalid-confirmation', httpStatus: 200 });
  }
  assert.deepEqual(await transport(async () => null)(message), { outcome: 'invalid-response', code: 'invalid-http-response' });
});

test('aborts and returns a timeout even if the injected fetch never settles', async () => {
  let signal;
  const send = transport((_url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  }, { timeoutMs: 5 });
  assert.deepEqual(await send(message), { outcome: 'transient', code: 'timeout' });
  assert.equal(signal.aborted, true);
});

test('honors revocation before sending and interrupts a still-open Resend request', async () => {
  let requestSignal;
  const send = transport((_url, options) => {
    requestSignal = options.signal;
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const pending = send(message, { signal: controller.signal });
  assert.equal(requestSignal.aborted, false);
  controller.abort();
  assert.deepEqual(await pending, { outcome: 'permanent', code: 'cancelled' });
  assert.equal(requestSignal.aborted, true);

  requestSignal = undefined;
  assert.deepEqual(await send(message, { signal: controller.signal }), { outcome: 'permanent', code: 'cancelled' });
  assert.equal(requestSignal, undefined);
});
