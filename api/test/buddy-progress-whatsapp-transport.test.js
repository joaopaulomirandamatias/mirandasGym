import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgressWhatsAppTransport } from '../coach/buddy/progress-whatsapp-transport.js';

const origin = 'https://evolution.example.test';
const apiKey = 'fixture-whatsapp-credential';
const instance = 'buddy_cloud-1';
const templateName = 'budboost_resumo_disponivel';
const to = '+5511912345678';
const messageId = 'wamid.HBgNNTUxMTkxMjM0NTY3OBUCABIYFjNFMDcwQUMxRjBFMTU4NTU4MjBFMAA=';
const transport = (fetchImpl, options = {}) => createProgressWhatsAppTransport({ origin, instance, apiKey, templateName, fetchImpl, ...options });
const json = (body, status = 201, headers) => Response.json(body, { status, headers });

test('posts only the approved template parameters to the configured instance and returns the WhatsApp ID', async () => {
  const calls = [];
  const send = transport(async (...args) => {
    calls.push(args);
    return json({ key: { id: messageId, remoteJid: to }, message: { conversation: 'provider output' }, other: apiKey });
  });

  const result = await send({
    to, endpoint: 'https://other.example.test', idempotencyKey: 'email-duplicate-key',
    name: 'other_template', language: 'en_US', components: [{ url: 'https://other.example.test' }],
  });
  assert.deepEqual(result, { outcome: 'accepted', messageId });
  assert.equal(calls.length, 1);
  const [url, request] = calls[0];
  const headers = new Headers(request.headers);
  assert.equal(url, `${origin}/message/sendTemplate/${instance}`);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'manual');
  assert.equal(headers.get('apikey'), apiKey);
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('idempotency-key'), null);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(request.signal.aborted, false);
  assert.deepEqual(JSON.parse(request.body), { number: to.slice(1), name: templateName, language: 'pt_BR', components: [] });
  assert.doesNotMatch(request.body, /fixture-whatsapp-credential|https:\/\/|email-duplicate-key/);
});

test('rejects unsafe config and malformed recipients before invoking fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({ key: { id: messageId } }); };
  for (const options of [
    { origin: 'http://evolution.example.test' }, { origin: origin + '/api' },
    { origin: 'https://user:password@evolution.example.test' }, { origin: origin + '?source=other' },
    { origin: origin + '#' }, { origin: 'https://' }, { instance: '../settings' }, { instance: 'id%2Fother' },
    { instance: 'id with spaces' }, { apiKey: '' }, { apiKey: 'value\nInjected: header' },
    { templateName: 'Invalid-Name' }, { language: 'pt-br' }, { timeoutMs: 0 }, { timeoutMs: 15_001 }, { fetchImpl: null },
  ]) assert.throws(() => transport(fetchImpl, options), { message: 'Invalid Buddy WhatsApp transport configuration.' });

  const send = transport(fetchImpl);
  for (const recipient of [null, [to], to.slice(1), to + '\n', '+010123456', '+5511 912345678',
    to + '@s.whatsapp.net', to + ',+5511912345679', '+1234567890123456']) {
    assert.deepEqual(await send({ to: recipient }), { outcome: 'rejected', code: 'invalid-recipient' });
  }
  assert.deepEqual(await send(), { outcome: 'rejected', code: 'invalid-recipient' });
  assert.equal(calls, 0);
});

test('treats a Graph or Evolution error envelope in a successful HTTP response as a refusal', async () => {
  const envelopes = [
    { error: { message: to, code: 132001 } },
    { error_data: { details: apiKey }, message: 'Template not approved', code: 132001 },
    { message: to, code: 131026 },
    { status: 422, response: { message: [to] } },
    { status: 'FAILED' },
  ];
  for (const body of envelopes) {
    // A mixed envelope must not conceal a refusal behind a well-formed ID.
    const send = transport(async () => json({ key: { id: messageId }, ...body }));
    assert.deepEqual(await send({ to }), { outcome: 'rejected', code: 'provider-refused' });
  }
});

test('treats missing, malformed, and oversized confirmations as ambiguous without relaying provider data', async () => {
  const responses = [
    () => new Response(null, { status: 204 }),
    () => new Response('not json', { status: 200 }),
    () => json({ status: 'PENDING', id: messageId }),
    () => json({ key: { id: to } }),
    () => json({ key: { id: 'wamid.abc\nunsafe' }, details: apiKey }),
    () => json({ key: { id: messageId }, large: 'a'.repeat(8192) }),
  ];
  for (const makeResponse of responses) {
    const send = transport(async () => makeResponse());
    assert.deepEqual(await send({ to }), { outcome: 'ambiguous', code: 'invalid-confirmation' });
  }
  assert.deepEqual(await transport(async () => null)({ to }), { outcome: 'ambiguous', code: 'invalid-response' });
});

test('never follows a redirect, retries, or leaks provider details on network and HTTP failures', async () => {
  const cases = [
    { status: 307, outcome: 'ambiguous', code: 'redirect' },
    { status: 400, outcome: 'rejected', code: 'provider-refused' },
    { status: 401, outcome: 'rejected', code: 'provider-refused' },
    { status: 408, outcome: 'ambiguous', code: 'provider-unavailable' },
    { status: 409, outcome: 'ambiguous', code: 'provider-unavailable' },
    { status: 429, outcome: 'rejected', code: 'rate-limited' },
    { status: 502, outcome: 'ambiguous', code: 'provider-unavailable' },
  ];
  for (const { status, outcome, code } of cases) {
    const called = [];
    const send = transport(async (url, options) => {
      called.push(url);
      assert.equal(options.redirect, 'manual');
      return json({ message: `${apiKey} - ${to}` }, status, { location: 'https://untrusted.example.test' });
    });
    assert.deepEqual(await send({ to }), { outcome, code });
    assert.deepEqual(called, [`${origin}/message/sendTemplate/${instance}`]);
  }
  const possibleSend = transport(async () => { throw new Error(`${apiKey} - ${to}`); });
  assert.deepEqual(await possibleSend({ to }), { outcome: 'ambiguous', code: 'network' });
});

test('times out a stuck fetch and an unfinished response body after just one provider call each', async () => {
  for (const result of [() => new Promise(() => {}), () => new Response(new ReadableStream(), { status: 200 })]) {
    const calls = [];
    const send = transport((_url, request) => {
      calls.push(request.signal);
      return result();
    }, { timeoutMs: 8 });
    assert.deepEqual(await send({ to }), { outcome: 'ambiguous', code: 'timeout' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].aborted, true);
  }
});

test('distinguishes cancellation before dispatch from a cancellation after fetch starts', async () => {
  const caller = new AbortController();
  const calls = [];
  const send = transport((_url, request) => {
    calls.push(request.signal);
    return new Promise(() => {});
  });
  const pending = send({ to }, { signal: caller.signal });
  caller.abort(new Error(apiKey));
  assert.deepEqual(await pending, { outcome: 'ambiguous', code: 'cancelled' });
  assert.deepEqual(await send({ to }, { signal: caller.signal }), { outcome: 'rejected', code: 'cancelled' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, true);
});
