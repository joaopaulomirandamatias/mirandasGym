import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

test('the recurring-only pilot exposes the catalog to eligible web sessions and authenticates the common webhook', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-recurring-server-'));
  const secret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const origin = 'https://budboost.test';
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  const users = [{ id: 'ana', name: 'Ana' }, { id: 'caio', name: 'Caio' }, { id: 'admin', name: 'Admin', admin: true }];
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  const catalog = [{ id: 'subscription-test', kind: 'individual', label: 'Teste', credits: 20, amountCents: 2300 },
    { id: 'group-test', kind: 'group', label: 'Grupo teste', credits: 50, amountCents: 4500 }];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.test', ADMIN_UIDS: '',
      BUDDY_ENABLED: '1', OPENAI_API_KEY: 'test-dummy-key-not-used', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '1', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'ana',
      ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(catalog), ASAAS_SANDBOX_API_KEY: 'test-dummy-key-not-used',
      ASAAS_SANDBOX_WEBHOOK_TOKEN: token
    }
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; fs.rmSync(dir, { recursive: true, force: true }); });
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  const address = `http://127.0.0.1:${await boundPort(child, () => logs)}`;
  const credential = uid => {
    const data = `${uid}:${Date.now() + 60_000}:0`;
    return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
  };
  const web = uid => ({ Cookie: `__Host-gymsid=${credential(uid)}` });
  async function call(endpoint, { method = 'GET', headers, body } = {}) {
    const response = await fetch(address + endpoint, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }

  const subscriptions = '/api/billing/buddy/subscriptions';
  const config = '/api/config';
  assert.equal((await call(config)).body.billing, undefined);
  const bearer = { Authorization: `Bearer ${credential('ana')}` };
  assert.equal((await call(config, { headers: bearer })).body.billing, undefined);
  assert.deepEqual((await call(config, { headers: web('ana') })).body.billing, { buddySubscriptionsSandbox: true });
  assert.equal((await call(subscriptions, { headers: bearer })).status, 404);
  assert.equal((await call(subscriptions, { headers: web('caio') })).status, 404);
  assert.deepEqual((await call(subscriptions, { headers: web('ana') })).body.plans, catalog.slice(0, 1));
  assert.equal((await call(subscriptions, { method: 'POST', headers: web('ana'), body: { planId: 'not-offered' } })).body.code, 'billing-plan-invalid');
  const crossSite = await call(subscriptions, { method: 'POST', headers: { ...web('ana'), Origin: 'https://other.example',
    'Sec-Fetch-Site': 'cross-site' }, body: { planId: catalog[0].id } });
  assert.equal(crossSite.body.code, 'origin-mismatch');

  const provisionGroup = await call('/api/admin/buddy/friends', { method: 'PUT', headers: web('admin'),
    body: { ownerId: 'ana', revision: null, action: 'start', limit: 0, expiresAt: Date.now() + 60_000, memberIds: ['ana', 'caio'] } });
  assert.equal(provisionGroup.status, 200);
  assert.deepEqual((await call(subscriptions, { headers: web('ana') })).body.plans, catalog);

  const webhook = '/api/billing/asaas/webhook';
  const event = { id: 'evt_1', event: 'CHECKOUT_PAID', checkout: { id: 'unrelated', externalReference: 'buddy_subscription_unknown',
    chargeTypes: ['RECURRENT'] } };
  assert.equal((await call(webhook, { method: 'POST', body: event })).status, 401);
  assert.equal((await call(webhook, { method: 'POST', body: event, headers: { 'asaas-access-token': token } })).status, 200);
  assert.equal((await call(subscriptions, { headers: web('ana') })).body.subscriptions.group.status, 'none');
});
