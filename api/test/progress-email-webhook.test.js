import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { createBuddyProgressEmailWebhook } from '../coach/buddy/progress-email-webhook.js';

const SECRET = 'whsec_' + Buffer.alloc(32, 8).toString('base64');
const NOW = Date.parse('2026-12-12T18:00:00Z');
const SIGNED_AT = String(NOW / 1000);
const EVENT_AT = '2026-12-01T10:12:30.987-03:00';
const EMAIL_ID = '56761188-7520-42d8-8898-ff6fc54ce618';
const JOB_KEY = 'd4'.repeat(32);
const ID = 'msg_buddyFixture';
const LIMIT = 64 * 1024;

const ack = { status: 200, body: { ok: true } };
const error = (status, code) => ({ status, body: { error: code, code } });
const signatureError = error(400, 'resend-signature-invalid');
const payloadError = error(400, 'resend-payload-invalid');

async function sign(raw, { id = ID, timestamp = SIGNED_AT, secret = SECRET } = {}) {
  const material = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const key = await webcrypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const input = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), raw]);
  const signature = await webcrypto.subtle.sign('HMAC', key, input);
  return 'v1,' + Buffer.from(signature).toString('base64');
}

function event(type = 'email.delivered') {
  return {
    type, created_at: EVENT_AT,
    data: {
      email_id: EMAIL_ID, message_id: '<unrelated-rfc-id@redacted.example>', from: 'buddy@example.test',
      to: ['private@example.test'], subject: 'Dados reservados do treino',
      created_at: '2026-12-01T10:00:00.000-03:00', tags: { buddy_progress_job: JOB_KEY, unrelated: 'metadata' },
      bounce: { message: 'private diagnostics' },
    },
  };
}

function fixture({ secret = SECRET, now = () => NOW, onStatus, onError } = {}) {
  const reads = [];
  const statuses = [];
  const errors = [];
  const handler = createBuddyProgressEmailWebhook({
    secret, now,
    async readBody(req, options) {
      reads.push(options);
      if (req.raw.length > options.limit) throw Object.assign(new Error('body too large'), { status: 413 });
      return req.raw;
    },
    json(res, status, body) { Object.assign(res, { status, body }); },
    onStatus(evt) {
      statuses.push(evt);
      return onStatus?.(evt);
    },
    onError(...args) {
      errors.push(args);
      return onError?.(...args);
    },
  });
  async function call(input, { id = ID, timestamp = SIGNED_AT, signature, headers = {} } = {}) {
    const raw = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
    const res = {};
    await handler({
      raw, headers: { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': signature ?? await sign(raw, { id, timestamp, secret }), ...headers },
    }, res);
    return res;
  }
  return { call, reads, statuses, errors };
}

test('uses the published Svix signature vector over the original bytes', async () => {
  const timestamp = '1731705121';
  const h = fixture({ secret: 'whsec_plJ3nmyCDGBKInavdOK15jsl', now: () => Number(timestamp) * 1000 });
  const raw = Buffer.from('{"event_type":"ping","data":{"success":true}}');
  const headers = {
    id: 'msg_loFOjxBNrRLzqYUf', timestamp,
    signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  };
  assert.deepEqual(await h.call(raw, headers), ack);
  assert.deepEqual(await h.call(Buffer.concat([raw, Buffer.from('\n')]), headers), signatureError);
  assert.deepEqual(await h.call(raw, { ...headers, id: headers.id + 'a' }), signatureError);
  assert.deepEqual(await h.call(raw, { ...headers, timestamp: '1731705122' }), signatureError);
  assert.deepEqual(h.statuses, []);
  assert.equal(h.reads.length, 4);
  assert.ok(h.reads.every(read => read.bytes === true && read.limit === LIMIT));
});

test('refuses invalid configuration and malformed or stale signed headers before reading the body', async () => {
  for (const secret of ['', 'wrong-prefix', 'whsec_', 'whsec_Zg==', 'whsec_Zh==', 'whsec_A=======']) {
    assert.throws(() => fixture({ secret }), { message: 'Invalid Buddy Resend webhook configuration' });
  }
  const h = fixture();
  for (const headers of [
    { 'svix-id': undefined }, { 'svix-id': [ID] }, { 'svix-timestamp': ['1731705121'] },
    { 'svix-timestamp': '1e9' }, { 'svix-timestamp': String(Number(SIGNED_AT) - 301) },
    { 'svix-timestamp': String(Number(SIGNED_AT) + 301) }, { 'svix-signature': 'v2,unsupported v1,abcd' },
  ]) {
    assert.deepEqual(await h.call(event(), { headers }), signatureError);
  }
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.statuses, []);
});

test('accepts the tolerance boundary, a safe roll-over signature and an authenticated older event', async () => {
  const h = fixture();
  const raw = Buffer.from(JSON.stringify(event(), null, 2));
  const wrong = 'v1,' + Buffer.alloc(32, 49).toString('base64');
  for (const signedAt of [Number(SIGNED_AT) - 300, Number(SIGNED_AT) + 300]) {
    const timestamp = String(signedAt);
    const right = await sign(raw, { timestamp });
    assert.deepEqual(await h.call(raw, { timestamp, signature: `v2,ignored ${wrong} ${right}` }), ack);
  }
  assert.deepEqual(h.statuses, [
    { jobKey: JOB_KEY, messageId: EMAIL_ID, occurredAt: Date.parse(EVENT_AT), status: 'delivered' },
    { jobKey: JOB_KEY, messageId: EMAIL_ID, occurredAt: Date.parse(EVENT_AT), status: 'delivered' },
  ]);
});

test('projects only a job key, email ID, root timestamp and supported status', async () => {
  const h = fixture();
  for (const status of ['delivered', 'bounced', 'failed', 'suppressed']) {
    const value = event('email.' + status);
    value.data.tags.buddy_progress_job = JOB_KEY.toUpperCase();
    assert.deepEqual(await h.call(value), ack);
    assert.deepEqual(h.statuses.at(-1), { jobKey: JOB_KEY, messageId: EMAIL_ID, status, occurredAt: Date.parse(EVENT_AT) });
  }
  assert.equal(h.statuses.length, 4);
  assert.deepEqual(h.errors, []);
});

test('ignores signed events outside the job contract and rejects malformed tagged events', async () => {
  const h = fixture();
  for (const value of [
    event('email.sent'), event('email.received'), event('__proto__'), {},
    { type: 'email.delivered', data: { tags: { different: JOB_KEY } } },
    { type: 'email.delivered', data: { tags: null } },
  ]) {
    assert.deepEqual(await h.call(value), ack);
  }
  for (const value of [
    { ...event(), created_at: '2026-02-30T00:00:00Z' },
    { ...event(), created_at: '2026-12-01T10:12:30.987' },
    { ...event(), created_at: Date.parse(EVENT_AT) },
    { ...event(), data: { ...event().data, email_id: '<rfc-id@example.test>' } },
    { ...event(), data: { ...event().data, tags: { buddy_progress_job: null } } },
    { ...event(), data: { ...event().data, tags: { buddy_progress_job: 'f'.repeat(65) } } },
    Buffer.from('{"bad json"'),
    ['not an envelope'],
  ]) {
    assert.deepEqual(await h.call(value), payloadError);
  }
  assert.deepEqual(h.statuses, []);
});

test('verifies the body before interpreting JSON and delegates the body limit to the server reader', async () => {
  const h = fixture();
  const validSignature = await sign(Buffer.from(JSON.stringify(event())));
  assert.deepEqual(await h.call(Buffer.from('malformed'), { signature: validSignature }), signatureError);
  const over = Buffer.alloc(LIMIT + 1, 120);
  await assert.rejects(h.call(over), { status: 413, message: 'body too large' });
  assert.deepEqual(await h.call(event(), { headers: { 'content-encoding': 'gzip' } }), error(415, 'resend-encoding-refused'));
  assert.deepEqual(await h.call(event(), { headers: { 'content-encoding': 'identity' } }), ack);
  assert.equal(h.reads.length, 3);
  assert.equal(h.statuses.length, 1);
});

test('returns a bounded retryable error and accepts a later retry after the store recovers', async () => {
  let shouldFail = true;
  const h = fixture({
    async onStatus() {
      if (shouldFail) throw new Error('Do not disclose payload or storage internals');
    },
    onError() { throw new Error('Do not disclose logging internals either'); },
  });
  assert.deepEqual(await h.call(event()), error(503, 'buddy-progress-email-unavailable'));
  assert.deepEqual(h.errors, [[]]);
  shouldFail = false;
  assert.deepEqual(await h.call(event()), ack);
  assert.equal(h.statuses.length, 2);
  assert.deepEqual(h.statuses[0], h.statuses[1]);
});
