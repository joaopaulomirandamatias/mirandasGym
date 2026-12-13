import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyProgressWhatsAppDelivery } from '../coach/buddy/progress-whatsapp-delivery.js';
import { boundPort } from './helpers.mjs';

const base = '/api/buddy/progress/whatsapp';
const webhook = base + '/webhook';
const origin = 'https://budboost.test';
const business = '+12025550100';
const recipient = '+12025550112';
const pilot = 'wa-user-a';
const outside = 'wa-user-b';
const wabaId = '100000001234';
const numberId = '100000005678';
const appSecret = 'a'.repeat(32);
const verifyToken = 'b'.repeat(48);
const sign = body => 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');

async function start(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-whatsapp-test-'));
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dataDir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({
    users: [{ id: pilot, name: 'A' }, { id: outside, name: 'B' }], creds: [], subs: [], invites: [],
  }));
  let child;
  let url;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  }
  async function restart({ enabled = true, pilotAccounts } = {}) {
    await stop();
    const env = {
      ...process.env, DATA_DIR: dataDir, PORT: '0', ORIGIN: origin,
      BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0',
      BUDDY_PROGRESS_WHATSAPP: enabled ? '1' : '0',
      BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER: business,
      BUDDY_PROGRESS_WHATSAPP_META_WABA_ID: wabaId,
      BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID: numberId,
      BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET: appSecret,
      BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN: verifyToken,
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN: 'https://evolution.example.test',
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE: 'budboost-fixture',
      BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY: 'fixture-only',
      BUDDY_PROGRESS_WHATSAPP_TEMPLATE: 'budboost_resumo',
      BUDDY_PROGRESS_WHATSAPP_LANGUAGE: 'pt_BR',
    };
    delete env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS;
    if (pilotAccounts !== undefined) env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS = pilotAccounts;
    const blockExternalFetch = 'globalThis.fetch = async () => { throw new Error("Unexpected provider call from WhatsApp fixture"); };';
    child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(blockExternalFetch), 'server.js'], {
      cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', part => log += String(part));
    child.stderr.on('data', part => log += String(part));
    url = 'http://127.0.0.1:' + await boundPort(child, () => log);
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await restart(options);
  function session(uid) {
    const payload = uid + ':' + (Date.now() + 3_600_000) + ':0';
    return '__Host-gymsid=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }
  async function call(method, route, { uid, body, signature, callerOrigin = origin } = {}) {
    const bytes = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const response = await fetch(url + route, {
      method,
      headers: {
        Origin: callerOrigin, ...(uid ? { Cookie: session(uid) } : {}),
        ...(bytes !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(signature ? { 'X-Hub-Signature-256': signature } : {}),
      },
      body: bytes,
    });
    const data = response.headers.get('Content-Type')?.includes('application/json')
      ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  return { call, dataDir, restart };
}

function metaMessage(text, from = recipient.slice(1)) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{
    field: 'messages',
    value: { metadata: { phone_number_id: numberId }, messages: [{
      id: 'wamid.TEST_01', from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text },
    }] },
  }] }] });
}

function metaReceipt(id, status, from = recipient.slice(1)) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{
    field: 'messages',
    value: { metadata: { phone_number_id: numberId }, statuses: [{ id, status, recipient_id: from }] },
  }] }] });
}

test('authenticates Meta over raw bytes and separates a confirmed number from consent', async t => {
  const { call, dataDir } = await start(t);
  const uid = 'wa-user-a';
  const other = 'wa-user-b';
  assert.equal((await call('GET', '/api/config')).data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', '/api/config', { uid })).data.buddyProgressWhatsApp, true);
  assert.equal((await call('GET', base)).status, 401);
  const challengeQuery = '?' + new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '629832',
  });
  assert.deepEqual(await call('GET', webhook + challengeQuery), { status: 200, data: '629832' });
  assert.equal((await call('PUT', base, { uid, body: { cadence: 'weekly', timeZone: 'America/Sao_Paulo' } })).status, 409);
  const issued = await call('POST', base + '/verify/request', { uid, body: { phone: recipient } });
  assert.equal(issued.status, 202);
  assert.equal(issued.data.verificationPending, true);
  assert.equal(issued.data.phoneMasked, null);
  const link = new URL(issued.data.challenge.url);
  assert.equal(link.origin, 'https://wa.me');
  assert.equal(link.pathname, '/' + business.slice(1));
  const text = link.searchParams.get('text');
  const batch = JSON.parse(metaMessage(text));
  batch.entry[0].changes[0].value.messages.unshift(...Array.from({ length: 70 }, (_, index) => ({
    id: 'wamid.BATCH_' + index, from: recipient.slice(1),
    timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'x'.repeat(4096) },
  })));
  const body = JSON.stringify(batch);
  assert.ok(Buffer.byteLength(body) > 256 * 1024);
  const unmatched = metaMessage(text, '12025550113');
  assert.equal((await call('POST', webhook, { body, uid })).status, 401);
  assert.equal((await call('POST', webhook, { body: body + '\n', signature: sign(body) })).status, 401);
  assert.equal((await call('POST', webhook, { body: unmatched, signature: sign(unmatched) })).status, 200);
  assert.equal((await call('GET', base, { uid })).data.verified, false);
  assert.equal((await call('POST', webhook, { body, signature: sign(body), callerOrigin: 'https://meta.example' })).status, 200);
  assert.deepEqual((await call('GET', base, { uid })).data, {
    cadence: 'off', timeZone: null, verified: true, phoneMasked: '•••• 0112', verificationPending: false,
  });
  assert.equal((await call('GET', base, { uid: other })).data.verified, false);
  const put = await call('PUT', base, { uid, body: { cadence: 'both', timeZone: 'America/Sao_Paulo' } });
  assert.equal(put.status, 200);
  assert.equal(put.data.cadence, 'both');
  const stored = fs.readFileSync(path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'), 'utf8');
  assert.equal(stored.includes(recipient), false);
  assert.equal(stored.includes(text), false);
  const optOut = metaMessage('SAIR');
  assert.equal((await call('POST', webhook, { body: optOut, signature: sign(optOut) })).status, 200);
  assert.deepEqual((await call('GET', base, { uid })).data, {
    cadence: 'off', timeZone: null, verified: false, phoneMasked: null, verificationPending: false,
  });
  assert.equal((await call('POST', webhook, { body, signature: sign(body) })).status, 200);
  assert.equal((await call('GET', base, { uid })).data.verified, false);
});

test('pausing outgoing notices preserves the configured Meta callback for opt-out', async t => {
  const { call } = await start(t, { enabled: false });
  const uid = 'wa-user-a';
  assert.equal((await call('GET', '/api/config', { uid })).data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', base, { uid })).status, 404);
  const optOut = metaMessage('SAIR');
  assert.deepEqual(await call('POST', webhook, { body: optOut, signature: sign(optOut) }), { status: 200, data: { ok: true } });
});

test('signed receipts still settle known attempts after pausing or removing an account from the pilot', async t => {
  const { call, dataDir, restart } = await start(t, { pilotAccounts: pilot });
  const webhookEvent = body => call('POST', webhook, { body, signature: sign(body) });
  const issued = await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } });
  assert.equal(issued.status, 202);
  assert.equal((await webhookEvent(metaMessage(new URL(issued.data.challenge.url).searchParams.get('text')))).status, 200);
  const timeZone = 'America/Sao_Paulo';
  assert.equal((await call('PUT', base, { uid: pilot, body: { cadence: 'weekly', timeZone } })).status, 200);

  const messageId = 'wamid.BEFORE_PAUSE';
  const secret = fs.readFileSync(path.join(dataDir, 'secret'), 'utf8');
  const digestKey = createHmac('sha256', secret).update('budboost-progress-whatsapp-v1').digest();
  const queue = createBuddyProgressWhatsAppDelivery({
    dataDir, digestKey, enabled: () => true, userIds: () => [pilot],
    destinationFor: () => ({ to: recipient, cadence: 'weekly', timeZone, since: { week: 0, month: null } }),
    now: () => Date.parse('2026-06-01T21:00:00Z'),
    readState: () => ({ weekStart: 1, workouts: [{ d: '2026-05-31' }] }),
    deliver: async () => ({ outcome: 'accepted', messageId }),
  });
  await queue.tick();
  const journal = path.join(dataDir, 'buddy-progress-whatsapp-deliveries.json');
  const attempts = () => new Map(JSON.parse(fs.readFileSync(journal, 'utf8')).accounts).get(pilot).attempts;
  assert.equal(attempts()[0].status, 'accepted');

  await restart({ enabled: false });
  assert.equal((await call('GET', base, { uid: pilot })).status, 404);
  const delivery = metaReceipt(messageId, 'delivered');
  assert.equal((await call('POST', webhook, { body: delivery })).status, 401);
  assert.equal((await webhookEvent(metaReceipt(messageId, 'delivered', '12025550113'))).status, 200);
  assert.equal((await webhookEvent(metaReceipt('wamid.UNKNOWN', 'delivered'))).status, 200);
  assert.equal(attempts()[0].status, 'accepted');
  assert.equal((await webhookEvent(delivery)).status, 200);
  assert.equal(attempts()[0].status, 'delivered');

  await restart({ pilotAccounts: outside });
  assert.equal((await call('GET', base, { uid: pilot })).status, 404);
  const read = metaReceipt(messageId, 'read');
  assert.equal((await webhookEvent(read)).status, 200);
  assert.equal(attempts()[0].status, 'read');
  assert.equal((await webhookEvent(metaMessage('SAIR'))).status, 200);
  assert.deepEqual(attempts(), []);
  assert.equal((await webhookEvent(read)).status, 200);
  assert.deepEqual(attempts(), []);
});

test('the pilot limits settings and enrollment while signed opt-out still revokes an excluded account', async t => {
  const { call, dataDir, restart } = await start(t);
  const issue = (uid, phone) => call('POST', base + '/verify/request', { uid, body: { phone } });
  const sendFromWhatsApp = text => {
    const body = metaMessage(text);
    return call('POST', webhook, { body, signature: sign(body) });
  };
  const weekly = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
  const issued = await issue(outside, recipient);
  assert.equal(issued.status, 202);
  const code = new URL(issued.data.challenge.url).searchParams.get('text');
  assert.equal((await sendFromWhatsApp(code)).status, 200);
  assert.equal((await call('PUT', base, { uid: outside, body: weekly })).data.cadence, 'weekly');
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'buddy-progress-whatsapp-contacts.json'), 'utf8')).contacts;
  assert.deepEqual(saved().map(([uid]) => uid), [outside]);

  await restart({ pilotAccounts: ` ${pilot}, another-pilot ` });
  const allowedConfig = await call('GET', '/api/config', { uid: pilot });
  assert.equal(allowedConfig.data.buddyProgressWhatsApp, true);
  const outsideConfig = await call('GET', '/api/config', { uid: outside });
  assert.equal(outsideConfig.data.signed_in, true);
  assert.equal(outsideConfig.data.buddyProgressWhatsApp, undefined);
  assert.equal((await call('GET', base)).status, 401);
  const denied = [
    await call('GET', base, { uid: outside }),
    await call('PUT', base, { uid: outside, body: weekly }),
    await call('DELETE', base, { uid: outside }),
    await issue(outside, '+12025550113'),
  ];
  for (const response of denied) {
    assert.equal(response.status, 404);
    assert.equal(response.data.code, 'buddy-progress-whatsapp-unavailable');
  }
  assert.equal((await issue(pilot, '+12025550113')).status, 202);
  assert.deepEqual(saved().map(([uid]) => uid), [outside, pilot]);
  assert.deepEqual(await sendFromWhatsApp('SAIR'), { status: 200, data: { ok: true } });
  assert.deepEqual(saved().map(([uid]) => uid), [pilot]);
  assert.equal((await call('GET', base, { uid: pilot })).data.verificationPending, true);
});

test('empty and malformed pilot lists disable WhatsApp scheduling and enrollment', async t => {
  for (const [label, pilotAccounts] of [
    ['empty list', ''],
    ['missing segment', pilot + ','],
    ['invalid ID', pilot + ', also invalid'],
  ]) {
    await t.test(label, async sub => {
      const { call } = await start(sub, { pilotAccounts });
      const config = await call('GET', '/api/config', { uid: pilot });
      assert.equal(config.data.signed_in, true);
      assert.equal(config.data.buddyProgressWhatsApp, undefined);
      assert.equal((await call('GET', base, { uid: pilot })).status, 404);
      assert.equal((await call('POST', base + '/verify/request', { uid: pilot, body: { phone: recipient } })).status, 404);
      const optOut = metaMessage('SAIR');
      assert.deepEqual(await call('POST', webhook, { body: optOut, signature: sign(optOut) }), { status: 200, data: { ok: true } });
    });
  }
});
