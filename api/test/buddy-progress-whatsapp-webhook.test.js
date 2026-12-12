import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { buddyWhatsAppWebhookConfig, createBuddyProgressWhatsAppWebhook } from '../coach/buddy/progress-whatsapp-webhook.js';

const path = '/api/buddy/progress/whatsapp/webhook';
const appSecret = 'f'.repeat(32);
const verifyToken = 's'.repeat(48);
const wabaId = '42123456789';
const numberId = '104567890123';
const phone = '5511987654321';
const code = 'abcdefghij123456789ABC';
const now = Date.UTC(2026, 11, 12);
const config = buddyWhatsAppWebhookConfig({ wabaId, numberId, appSecret, verifyToken });
const message = (body, timestamp = now / 1000 - 5, extra = {}) => ({
  id: 'wamid.TEST_MESSAGE', from: phone, timestamp: String(timestamp), type: 'text', text: { body }, ...extra,
});
const status = { id: 'wamid.OUTBOUND_MESSAGE', recipient_id: phone, status: 'delivered' };
const change = (value, field = 'messages') => ({ field, value: { metadata: { phone_number_id: numberId }, ...value } });
const event = (...changes) => ({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes }] });
const sign = bytes => 'sha256=' + createHmac('sha256', appSecret).update(bytes).digest('hex');

function setup({ configured = config, onVerify = () => {} } = {}) {
  const effects = [];
  let reads = 0;
  const routes = createBuddyProgressWhatsAppWebhook({
    config: configured, now: () => now,
    contacts: {
      acceptVerification(value) { effects.push(['verified', value]); onVerify(); },
      optOut(from, options) { effects.push(['off', from, options]); },
    },
    delivery: { onStatus(value) { effects.push(['receipt', value]); } },
    readBody(req, options) {
      reads++;
      assert.deepEqual(options, { bytes: true });
      return req.bytes;
    },
    json(res, status, body) { res.response = { status, body }; },
    onError() { effects.push(['error']); },
  });
  async function call(method, { url = path, data, header, extra = {} } = {}) {
    const bytes = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data ?? {}));
    const response = {};
    const res = {
      set response(value) { Object.assign(response, value); },
      writeHead(status, headers) { Object.assign(response, { status, headers }); },
      end(body) { response.body = body; },
    };
    await routes[method + ' ' + path]({ url, bytes, headers: { 'x-hub-signature-256': header === undefined ? sign(bytes) : header, ...extra } }, res);
    return response;
  }
  return { call, effects, reads: () => reads };
}

test('accepts only the separate verification token and returns the exact challenge as text', async () => {
  const s = setup();
  const query = (token, challenge) => path + '?' + new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': challenge,
  });
  assert.deepEqual(await s.call('GET', { url: query(verifyToken, '012345') }), {
    status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, body: '012345',
  });
  assert.equal((await s.call('GET', { url: query(appSecret, '123') })).status, 403);
  assert.equal((await s.call('GET', { url: query(verifyToken, '<html>') })).status, 403);
  assert.throws(() => buddyWhatsAppWebhookConfig({ wabaId, numberId, appSecret, verifyToken: appSecret }), TypeError);
});

test('requires a signature over the original JSON bytes before applying actions', async () => {
  const s = setup();
  const data = JSON.stringify(event(change({ messages: [message('BUDBOOST ' + code)] })));
  const header = sign(data);
  for (const invalid of [null, 'sha256=invalid', 'not-a-signature']) {
    assert.equal((await s.call('POST', { data, header: invalid })).status, 401);
  }
  assert.equal(s.reads(), 0);
  assert.equal((await s.call('POST', { data: data + ' ', header })).status, 401);
  assert.equal((await s.call('POST', { data, header, extra: { 'content-encoding': 'gzip' } })).status, 415);
  assert.deepEqual(s.effects, []);
  assert.equal((await s.call('POST', { data: data + ' ' })).status, 200);
  assert.deepEqual(s.effects, [['verified', { from: '+' + phone, code, at: now - 5000 }]]);
});

test('filters the WABA, number, message type and recognised signed commands and receipts', async () => {
  const s = setup();
  const valid = change({
    messages: [
      message('saIR', now / 1000 - 2), message('  budboost ' + code, now / 1000 - 3),
      message('sair do treino'), message('SAIR', now / 1000 + 500), message('SAIR', now / 1000, { from: 'test@g.us' }),
      message('SAIR', now / 1000, { type: 'interactive' }),
    ],
    statuses: [status, { ...status, recipient_id: 'invalid' }, { ...status, status: 'other' }],
  });
  const data = event(change({ metadata: { phone_number_id: '100000000' }, messages: [message('SAIR')] }),
    change({ messages: [message('SAIR')] }, 'smb_message_echoes'), valid);
  data.entry.unshift({ id: '00000', changes: [valid] });
  assert.deepEqual(await s.call('POST', { data }), { status: 200, body: { ok: true } });
  assert.deepEqual(s.effects, [
    ['verified', { from: '+' + phone, code, at: now - 3000 }],
    ['off', '+' + phone, { at: now - 2000 }],
    ['receipt', { from: '+' + phone, messageId: status.id, status: status.status }],
  ]);
});

test('processes the same-second opt-out after verification regardless of batch order', async () => {
  const s = setup();
  const data = event(change({ messages: [message('SAIR')] }), change({ messages: [message('BUDBOOST ' + code)] }));
  await s.call('POST', { data });
  assert.deepEqual(s.effects.map(entry => entry[0]), ['verified', 'off']);
});

test('acknowledges unknown signed events and returns sanitised failures when persistence fails', async () => {
  const s = setup({ onVerify() { throw new Error('private data that must not be returned'); } });
  assert.equal((await s.call('POST', { data: '{' })).status, 400);
  assert.equal((await s.call('POST', { data: { object: 'unknown' } })).status, 200);
  assert.deepEqual(s.effects, []);
  const result = await s.call('POST', { data: event(change({ messages: [message('BUDBOOST ' + code)] })) });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { code: 'buddy-progress-whatsapp-unavailable', error: 'buddy-progress-whatsapp-unavailable' });
});

test('disabled callback does not parse or authenticate requests', async () => {
  const s = setup({ configured: null });
  assert.equal((await s.call('POST')).status, 404);
  assert.equal((await s.call('GET')).status, 404);
  assert.equal(s.reads(), 0);
});
