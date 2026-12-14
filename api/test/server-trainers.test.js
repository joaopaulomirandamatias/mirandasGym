/* The trainer routes end to end against the real server.js in a child process: an admin makes a
   gym and a trainer, the trainer makes a code, a member reads it, says yes, the trainer confirms,
   the member changes and ends it, reads the log, exports it and deletes the account. Plus the
   switch being off, the budgets, code guessing, and ADMIN_DATA_VIEW off and on. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort, eventually } from './helpers.mjs';
import { billingCycle, billingDay } from '../billing/store.js';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const mint = (uid, kind) => {
  const payload = `${uid}:${Date.now() + 86400000}:0${kind ? `:${kind}` : ''}`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};
const USERS = [
  { id: 'u_admin', name: 'Adam', admin: true, owner: true },
  { id: 'u_marco', name: 'Marco' },
  { id: 'u_lena', name: 'Lena' },
  { id: 'u_lea', name: 'Lea' },
  { id: 'u_tim', name: 'Tim' },
];

async function start(t, env = {}, orders = []) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-trainers-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: USERS.map(u => ({ ...u, created: new Date().toISOString() })), creds: [], subs: [], invites: [] }));
  if (orders.length) {
    const dir = path.join(dataDir, 'billing');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'asaas-sandbox.json'), JSON.stringify({ v: 1, orders, events: [] }));
  }
  fs.writeFileSync(path.join(dataDir, 'state-u_lea.json'), JSON.stringify({
    unit: 'kg', _rev: 3, workouts: [{ id: 'w1', name: 'Push A', d: '2026-11-01', start: 1, end: 2, entries: [] }],
    bodyweight: [{ d: '2026-11-01', w: 68.4 }], routines: [{ id: 'r1', name: 'Push A', ex: [] }]
  }));
  const asaasFixture = `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (!url.hostname.endsWith('.asaas.com')) return originalFetch(input, options);
      if (url.hostname === 'api-sandbox.asaas.com') {
        if (url.pathname === '/v3/subscriptions/sub_fixture_personal' && options?.method === 'DELETE') {
          console.log('Personal Sandbox fixture confirmed deletion');
          return Response.json({ id: 'sub_fixture_personal', deleted: true });
        }
        if (url.pathname === '/v3/checkouts/checkout_fixture_personal/cancel' && options?.method === 'POST') {
          console.log('Personal Sandbox fixture confirmed checkout cancellation');
          return Response.json({ id: 'checkout_fixture_personal', status: 'CANCELED' });
        }
        if (url.pathname === '/v3/payments/pay_fixture_personal' && options?.method === 'GET') {
          return Response.json({ id: 'pay_fixture_personal', subscription: 'sub_fixture_personal', status: 'REFUNDED',
            value: 9.90, billingType: 'CREDIT_CARD', refunds: [{ value: 9.90, status: 'DONE' }] });
        }
      }
      throw new Error('Unexpected Sandbox fixture request');
    };
  `;
  const preload = orders.length ? ['--import', 'data:text/javascript,' + encodeURIComponent(asaasFixture)] : [];
  const child = spawn(process.execPath, [...preload, 'server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', TRAINERS: 'on', ...env }
  });
  const h = { log: '', dataDir };
  child.stdout.on('data', d => h.log += d);
  child.stderr.on('data', d => h.log += d);
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => h.log);
  h.call = async (who, method, p, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: `gymsid=${mint(who)}` } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  return h;
}

test('the billing sandbox applies its account and webhook checks through the normal HTTP server', async t => {
  const token = 'temporary-test-token'.repeat(2);
  const h = await start(t, {
    ORIGIN: 'https://budboost.test',
    ASAAS_PERSONAL_SANDBOX: '1',
    ASAAS_SANDBOX_API_KEY: 'sandbox-fixture',
    ASAAS_SANDBOX_WEBHOOK_TOKEN: token,
    ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'u_marco',
    ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([{ id: 'test', label: 'Teste', seats: 2, amountCents: 990 }])
  });
  const { call } = h;
  const webhook = '/api/billing/asaas/webhook';
  const verify = { 'asaas-access-token': token };
  assert.equal((await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true })).status, 200);
  assert.equal((await call(null, 'GET', '/api/config')).body.billing, undefined);
  assert.equal((await call('u_lea', 'GET', '/api/billing/personal')).status, 404);
  assert.equal((await call('u_marco', 'GET', '/api/config')).body.billing.personalSandbox, true);
  for (const paired of [{ Authorization: `Bearer ${mint('u_marco', 'b')}` }, { Cookie: `gymsid=${mint('u_marco', 'b')}` }]) {
    assert.equal((await call(null, 'GET', '/api/config', null, paired)).body.billing, undefined);
    assert.equal((await call(null, 'GET', '/api/billing/personal', null, paired)).status, 404);
    assert.equal((await call(null, 'POST', '/api/billing/personal', { planId: 'test' }, paired)).status, 404);
  }
  assert.equal((await call('u_marco', 'GET', '/api/billing/personal')).body.plan.limit, 0);
  assert.equal((await call('u_marco', 'POST', '/api/billing/personal', { planId: 'other' })).status, 400);
  assert.equal((await call(null, 'POST', webhook, { event: 'UNKNOWN_TEST_EVENT' })).status, 401);
  assert.equal((await call(null, 'POST', webhook, { event: 'UNKNOWN_TEST_EVENT' }, verify)).status, 200);
  assert.equal((await call(null, 'POST', webhook, { event: 'UNKNOWN_TEST_EVENT', value: 'a'.repeat(64 * 1024) }, verify)).status, 413);
});

test('an existing browser subscriber can find and cancel their renewal without a trainer role', async t => {
  const plan = { id: 'test', label: 'Teste', seats: 2, amountCents: 990 };
  const order = { id: crypto.randomUUID(), userId: 'u_marco', plan, status: 'paid', day: '2026-12-05',
    subscriptionId: 'sub_fixture_personal', subscriptionEnded: false, payments: [] };
  const h = await start(t, {
    ORIGIN: 'https://budboost.test', ASAAS_PERSONAL_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'sandbox-fixture',
    ASAAS_SANDBOX_WEBHOOK_TOKEN: 'temporary-test-token'.repeat(2), ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'u_marco',
    ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([plan]),
  }, [order]);
  const { call } = h;
  assert.deepEqual((await call('u_marco', 'GET', '/api/config')).body.billing, { personalRenewal: true });
  assert.equal((await call('u_lea', 'GET', '/api/config')).body.billing, undefined);
  assert.equal((await call(null, 'GET', '/api/config')).body.billing, undefined);
  assert.equal((await call(null, 'GET', '/api/config', null, { Authorization: `Bearer ${mint('u_marco')}` })).body.billing, undefined);
  const result = await call('u_marco', 'GET', '/api/billing/personal');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.renewal, { orderId: order.id, status: 'active', canCancel: true });
  assert.deepEqual(result.body.plans, []);
  assert.equal(result.body.canStartCheckout, false);
  assert.equal(result.body.plan.limit, 0);
  assert.equal(result.body.checkout, null);
  assert.equal(JSON.stringify(result.body).includes(order.subscriptionId), false);
  assert.equal((await call('u_lea', 'POST', '/api/billing/personal/cancel', { orderId: order.id })).status, 404);
  assert.equal((await call(null, 'POST', '/api/billing/personal/cancel', { orderId: order.id })).status, 404);
  assert.equal((await call(null, 'POST', '/api/billing/personal/cancel', { orderId: order.id },
    { Authorization: `Bearer ${mint('u_marco')}` })).status, 404);
  const stopped = await call('u_marco', 'POST', '/api/billing/personal/cancel', { orderId: order.id });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body.renewal, { orderId: order.id, status: 'cancelled', canCancel: false });
  assert.equal((await call('u_marco', 'POST', '/api/billing/personal/cancel', { orderId: order.id })).status, 200);
  assert.equal((await call('u_marco', 'GET', '/api/config')).body.billing, undefined);
  assert.equal(h.log.split('Personal Sandbox fixture confirmed deletion').length - 1, 1);
});

test('only the browser account that opened a hosted checkout can find and cancel it', async t => {
  const plan = { id: 'test', label: 'Teste', seats: 2, amountCents: 990 };
  const order = {
    id: crypto.randomUUID(), userId: 'u_marco', plan, status: 'ready', day: new Date().toISOString().slice(0, 10),
    checkoutId: 'checkout_fixture_personal', checkoutUntil: Date.now() + 600_000,
    checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show?id=checkout_fixture_personal', payments: []
  };
  const fixture = await start(t, {
    ORIGIN: 'https://budboost.test', ASAAS_PERSONAL_SANDBOX: '1', ASAAS_SANDBOX_API_KEY: 'sandbox-fixture',
    ASAAS_SANDBOX_WEBHOOK_TOKEN: 'temporary-test-token'.repeat(2), ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'u_marco',
    ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([plan])
  }, [order]);
  const { call } = fixture;
  const path = '/api/billing/personal';
  const cancel = `${path}/checkout/cancel`;
  const body = { orderId: order.id };
  assert.deepEqual((await call('u_marco', 'GET', '/api/config')).body.billing, { personalCheckout: true });
  assert.equal((await call('u_lea', 'GET', '/api/config')).body.billing, undefined);
  assert.equal((await call(null, 'GET', '/api/config', null, { Authorization: `Bearer ${mint('u_marco')}` })).body.billing, undefined);
  const snapshot = await call('u_marco', 'GET', path);
  assert.equal(snapshot.status, 200);
  assert.deepEqual(snapshot.body.checkout, { orderId: order.id, planId: plan.id, status: 'ready', canCancel: true });
  assert.deepEqual(snapshot.body.plans, []);
  assert.equal(snapshot.body.canStartCheckout, false);
  assert.equal(JSON.stringify(snapshot.body).includes(order.checkoutId), false);
  assert.equal((await call('u_lea', 'POST', cancel, body)).status, 404);
  assert.equal((await call(null, 'POST', cancel, body)).status, 404);
  assert.equal((await call(null, 'POST', cancel, body, { Authorization: `Bearer ${mint('u_marco')}` })).status, 404);
  const stopped = await call('u_marco', 'POST', cancel, body);
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body.checkout, { orderId: order.id, planId: plan.id, status: 'cancelled', canCancel: false });
  assert.equal((await call('u_marco', 'POST', cancel, body)).status, 200);
  assert.equal((await call('u_marco', 'GET', '/api/config')).body.billing, undefined);
  assert.equal(fixture.log.split('Personal Sandbox fixture confirmed checkout cancellation').length - 1, 1);
});

test('Personal seats and owner management survive a paused pilot on its own journal', async t => {
  const token = 'temporary-test-token'.repeat(2);
  const env = { ORIGIN: 'https://budboost.test', ASAAS_PERSONAL_SANDBOX: '0', ASAAS_SANDBOX_API_KEY: 'sandbox-fixture',
    ASAAS_SANDBOX_WEBHOOK_TOKEN: token, ASAAS_BUDDY_TOPUPS_SANDBOX: '0', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0', ASAAS_PERSONAL_SPLIT_SANDBOX: '0' };
  const plan = { id: 'test', label: 'Teste', seats: 2, amountCents: 990, buddyCredits: 20 };
  const day = billingDay(Date.now());
  const cycle = { id: 'pay_fixture_personal', ...billingCycle(day), paid: true, status: 'paid' };
  const paidOrder = { id: crypto.randomUUID(), userId: 'u_marco', plan, status: 'paid', day,
    subscriptionId: 'sub_fixture_personal', subscriptionEnded: false, payments: [cycle] };
  const refund = { id: 'refund-test', event: 'PAYMENT_REFUNDED', payment: { id: cycle.id, subscription: paidOrder.subscriptionId } };
  const billing = '/api/billing/personal';
  const webhook = '/api/billing/asaas/webhook';

  for (const connected of [true, false]) {
    const h = await start(t, connected ? env : { ...env, ASAAS_SANDBOX_API_KEY: '', ASAAS_SANDBOX_WEBHOOK_TOKEN: '' }, [paidOrder]);
    const { call } = h;
    assert.equal((await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true })).status, 200);
    assert.equal((await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_tim', free: true })).status, 200);
    assert.deepEqual((await call('u_marco', 'GET', '/api/config')).body.billing, { personalRenewal: true, personalActiveCycle: true });
    const mobile = { Authorization: `Bearer ${mint('u_marco')}` };
    assert.equal((await call(null, 'GET', '/api/config', null, mobile)).body.billing, undefined);
    assert.equal((await call(null, 'GET', '/api/trainer', null, mobile)).body.seats.limit, 2);
    assert.equal((await call('u_tim', 'GET', '/api/trainer')).body.seats, null);
    const info = await call('u_marco', 'GET', billing);
    assert.equal(info.body.providerAvailable, connected);
    assert.equal(info.body.plan.limit, 2);
    assert.equal(info.body.plan.buddyCredits, undefined);
    assert.deepEqual(info.body.plans, []);
    assert.equal((await call('u_marco', 'POST', billing, { planId: plan.id })).status, 404);
    assert.equal((await call('u_lea', 'POST', `${billing}/cancel`, { orderId: paidOrder.id })).status, 404);
    const cancellation = await call('u_marco', 'POST', `${billing}/cancel`, { orderId: paidOrder.id });
    assert.equal(cancellation.status, connected ? 200 : 503);
    assert.deepEqual((await call('u_marco', 'GET', billing)).body.renewal,
      { orderId: paidOrder.id, status: connected ? 'cancelled' : 'active', canCancel: false });
    assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.seats.limit, 2);
    if (connected) {
      assert.deepEqual((await call('u_marco', 'GET', '/api/config')).body.billing, { personalActiveCycle: true });
      assert.equal((await call(null, 'POST', webhook, refund)).status, 401);
      assert.equal((await call(null, 'POST', webhook, refund, { 'asaas-access-token': token })).status, 200);
      await eventually(async () => (await call('u_marco', 'GET', '/api/trainer')).body.seats.limit === 0);
      assert.equal((await call('u_marco', 'GET', billing)).status, 404);
    } else {
      assert.equal((await call(null, 'POST', webhook, refund, { 'asaas-access-token': token })).status, 404);
    }
  }
});

test('the whole road: gym, trainer, code, consent, confirm, change, disconnect, log, export, delete', async t => {
  const h = await start(t);
  const { call } = h;
  // Config tells a session the feature is on.
  assert.equal((await call('u_lea', 'GET', '/api/config')).body.trainers.on, true);
  assert.deepEqual((await call('u_lea', 'GET', '/api/config')).body.trainers.roles, { trainer: false, lead: false });
  assert.equal((await call(null, 'GET', '/api/config')).body.trainers, undefined);

  // The admin makes a gym and gives Marco the trainer role, Lena the lead role.
  assert.equal((await call('u_marco', 'POST', '/api/admin/gyms/new', { name: 'FitBox' })).status, 403);
  const gym = (await call('u_admin', 'POST', '/api/admin/gyms/new', { name: '  FitBox Bülach  ', contact: 'privacy@fitbox.test' })).body.gym;
  assert.equal(gym.name, 'FitBox Bülach');
  assert.equal((await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_marco', role: 'trainer' })).status, 200);
  assert.equal((await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_lena', role: 'lead' })).status, 200);
  assert.equal((await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_lena', role: 'boss' })).status, 400);
  const list = (await call('u_admin', 'GET', '/api/admin/gyms')).body;
  assert.equal(list.gyms[0].counts.trainers, 1);
  assert.deepEqual(list.gyms[0].staff.map(s => s.name).sort(), ['Lena', 'Marco']);

  // Tim is no trainer: no code for him.
  assert.equal((await call('u_tim', 'POST', '/api/trainer/codes', {})).status, 403);
  assert.deepEqual((await call('u_marco', 'GET', '/api/config')).body.trainers.roles, { trainer: true, lead: false });
  assert.deepEqual((await call('u_lena', 'GET', '/api/config')).body.trainers.roles, { trainer: false, lead: true });
  const made = (await call('u_marco', 'POST', '/api/trainer/codes', { gymId: gym.id, maxUses: 5 })).body;
  assert.match(made.code, /^TR-/);
  assert.match(made.link, /#\/settings\/trainer\?code=TR-/);

  // Lea reads the code: who, which gym, what the screen starts with, the consent text.
  const preview = (await call('u_lea', 'POST', '/api/sharing/code', { code: made.code.toLowerCase() })).body;
  assert.equal(preview.trainer.name, 'Marco');
  assert.equal(preview.gym.name, 'FitBox Bülach');
  assert.deepEqual(preview.gym.leads, ['Lena']);
  assert.equal(preview.gym.contact, 'privacy@fitbox.test');
  assert.equal(preview.leadDefaults.plans, 'view');
  const consent = { v: preview.consent.v, hash: preview.consent.hash };

  // An outdated consent is refused with the current one.
  const stale = await call('u_lea', 'POST', '/api/sharing/connect', { code: made.code, scopes: preview.defaults, consent: { v: 0, hash: 'x' } });
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'consent-outdated'); assert.equal(stale.body.consent.hash, consent.hash);
  const conn = (await call('u_lea', 'POST', '/api/sharing/connect', { code: made.code, scopes: { ...preview.defaults, bodyweight: 'apply' }, leadScopes: { ...preview.leadDefaults, bodyweight: 'off' }, consent, lang: 'de' })).body;
  assert.equal(conn.status, 'pending');

  // Marco sees the request, not her data; he confirms.
  let tr = (await call('u_marco', 'GET', '/api/trainer')).body;
  assert.equal(tr.requests.length, 1); assert.equal(tr.requests[0].member.name, 'Lea');
  assert.equal(tr.members.length, 0);
  assert.equal(JSON.stringify(tr).includes('68.4'), false);
  assert.equal((await call('u_tim', 'POST', '/api/trainer/requests/answer', { id: conn.id, accept: true })).status, 404);
  assert.equal((await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: conn.id, accept: true })).body.status, 'active');
  tr = (await call('u_marco', 'GET', '/api/trainer')).body;
  assert.equal(tr.members.length, 1);
  assert.equal(tr.members[0].levels.bodyweight, 'apply');
  assert.equal(tr.members[0].levels.photos, 'off');

  // Lea's page: one connection, the lead row narrowed as she picked.
  let mine = (await call('u_lea', 'GET', '/api/sharing')).body;
  assert.equal(mine.connections.length, 1);
  assert.equal(mine.connections[0].lead.scopes.bodyweight, 'off');
  assert.equal(mine.connections[0].lead.scopes.workouts, 'view');
  assert.equal(mine.gyms[0].name, 'FitBox Bülach');

  // She turns workouts off; the lead row follows.
  const upd = (await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'off', plans: 'suggest' }, consent })).body;
  assert.equal(upd.scopes.workouts, 'off'); assert.equal(upd.pairScopes.workouts, 'off');
  // Tim cannot touch her grant.
  assert.equal((await call('u_tim', 'POST', '/api/sharing/update', { id: conn.id, scopes: {}, consent })).status, 404);
  assert.equal((await call('u_tim', 'POST', '/api/sharing/disconnect', { id: conn.id })).status, 404);

  // Marco removed from the gym: Lea's connection shows as paused, Marco's member list too.
  await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_marco', role: 'trainer', on: false });
  mine = (await call('u_lea', 'GET', '/api/sharing')).body;
  assert.equal(mine.connections[0].paused, 'left-gym');
  assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.members[0].levels.metrics, 'off');
  await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_marco', role: 'trainer', on: true });

  // She disconnects. Gone for Marco on the next request.
  assert.equal((await call('u_lea', 'POST', '/api/sharing/disconnect', { id: conn.id })).status, 200);
  assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.members.length, 0);
  assert.equal((await call('u_lea', 'GET', '/api/sharing')).body.connections.length, 0);

  // Her log says what happened, in order; only she reads it.
  const lg = (await call('u_lea', 'GET', '/api/sharing/log')).body.log.map(e => e.ev);
  // Marco leaving the gym is in it too (her offer to keep him privately lapsed when he came back).
  assert.deepEqual(lg, ['grant.end', 'trainer.left-gym', 'grant.update', 'grant.accept', 'gym.lead', 'grant.create']);
  assert.equal((await call('u_marco', 'GET', '/api/sharing/log')).body.log.length, 0);

  // The export has the grants, the consents with version and hash, and the log.
  const ex = await call('u_lea', 'GET', '/api/sharing/export');
  assert.equal(ex.headers.get('content-disposition'), 'attachment; filename="budboost-sharing.json"');
  assert.equal(ex.body.consents.every(c => c.hash && c.v), true);
  assert.equal(ex.body.consents[0].lang, 'de');
  assert.equal(ex.body.log.length, 6);
  // Her inbox travels with it: the "Marco is now your trainer" and "sharing changed" notices.
  assert.deepEqual(ex.body.inbox.filter(i => i.kind === 'notice').map(i => i.notice).sort(), ['connected', 'scopes']);
  assert.equal(ex.body.grants.length, 2);

  // She leaves the gym, then deletes her account: nothing of her is left in org.json or share/.
  assert.equal((await call('u_lea', 'POST', '/api/sharing/leave', { gymId: gym.id })).status, 200);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/leave', { gymId: gym.id })).status, 404);
  const del = await call('u_admin', 'POST', '/api/admin/user/delete', { id: 'u_lea' });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  const orgFile = fs.readFileSync(path.join(h.dataDir, 'org.json'), 'utf8');
  assert.equal(orgFile.includes('u_lea'), false);
  assert.equal(fs.existsSync(path.join(h.dataDir, 'share', 'u_lea.json')), false);
});

test('a trainer deleting their account leaves the members their log, without the name', async t => {
  const { call, dataDir } = await start(t);
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  const { code } = (await call('u_marco', 'POST', '/api/trainer/codes', {})).body;
  const p = (await call('u_tim', 'POST', '/api/sharing/code', { code })).body;
  assert.equal(p.gym, null); assert.equal(p.leadDefaults, null);
  const c = (await call('u_tim', 'POST', '/api/sharing/connect', { code, scopes: p.defaults, consent: { v: p.consent.v, hash: p.consent.hash } })).body;
  await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: c.id, accept: true });
  // The admin removes Marco's account (he is not an admin).
  assert.equal((await call('u_admin', 'POST', '/api/admin/user/delete', { id: 'u_marco' })).status, 200);
  const log = JSON.parse(fs.readFileSync(path.join(dataDir, 'share', 'u_tim.json'), 'utf8')).log;
  assert.equal(JSON.stringify(log).includes('Marco'), false);
  assert.ok(log.some(e => e.ev === 'grant.accept'));
  assert.equal((await call('u_tim', 'GET', '/api/sharing')).body.connections.length, 0);
});

test('a private trainer allocates the last available seat once, and ending a grant preserves the member’s data', async t => {
  const { call, dataDir } = await start(t);
  const overview = user => call(user, 'GET', '/api/trainer');
  const accept = id => call('u_marco', 'POST', '/api/trainer/requests/answer', { id, accept: true });
  const configure = (user, plan) => call(user, 'POST', '/api/admin/user/trainer/seats', { id: 'u_marco', ...plan });
  const dataFile = path.join(dataDir, 'state-u_lea.json');
  const historicalWorkouts = JSON.parse(fs.readFileSync(dataFile, 'utf8')).workouts;
  fs.writeFileSync(path.join(dataDir, 'state-u_marco.json'), JSON.stringify({
    unit: 'kg', _rev: 1, routines: [{ id: 'm1', name: 'Full body', ex: [{ id: 'squat' }] }]
  }));
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  assert.equal((await overview('u_marco')).body.seats, null);
  const { code } = (await call('u_marco', 'POST', '/api/trainer/codes', { maxUses: 3 })).body;
  const requestSeat = async member => {
    const { body: preview } = await call(member, 'POST', '/api/sharing/code', { code });
    assert.equal(preview.seats, undefined);
    const r = await call(member, 'POST', '/api/sharing/connect', { code, scopes: { ...preview.defaults, plans: 'apply' }, consent: preview.consent });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'pending');
    return r.body.id;
  };

  const lea = await requestSeat('u_lea');
  assert.equal((await accept(lea)).status, 200, 'legacy trainers can activate a new grant');
  assert.equal((await configure('u_marco', { limit: 2 })).status, 403);
  assert.equal((await configure('u_admin', { limit: '2' })).body.code, 'trainer-seats-limit');
  assert.equal((await configure('u_admin', { limit: 2, expiresAt: 'later' })).body.code, 'trainer-seats-expiry');
  const plan = await configure('u_admin', { limit: 2 });
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.body.seats, { limit: 2, used: 1, held: 0, occupied: 1, available: 1, expiresAt: null, status: 'active' });
  assert.equal((await configure('u_admin', { id: 'u_tim', limit: 2 })).body.code, 'not-free');

  const pending = [await requestSeat('u_lena'), await requestSeat('u_tim')];
  assert.equal((await overview('u_marco')).body.seats.used, 1, 'pending requests do not use a seat');
  const results = await Promise.all(pending.map(accept));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(results.find(r => r.status === 409).body.code, 'trainer-seats-full');
  const waiting = pending[results.findIndex(r => r.status === 409)];
  const own = (await overview('u_marco')).body;
  assert.equal(own.seats.used, 2);
  assert.equal(own.seats.available, 0);
  assert.equal(own.requests[0].id, waiting);
  assert.equal((await overview('u_tim')).body.seats, null);
  const admin = (await call('u_admin', 'GET', '/api/admin/gyms')).body;
  assert.deepEqual(admin.freeTrainers.find(p => p.id === 'u_marco').seats, own.seats);
  assert.equal((await call('u_marco', 'GET', '/api/trainer/member?id=u_lea')).status, 200);
  const assigned = await call('u_marco', 'POST', '/api/trainer/assign', { memberIds: ['u_lea', 'u_lena', 'u_tim'], routineId: 'm1' });
  assert.equal(assigned.status, 200);
  assert.deepEqual(assigned.body.results.map(r => r.outcome).sort(), ['applied', 'applied', 'skipped'], JSON.stringify(assigned.body.results));
  const newStudent = assigned.body.results.find(r => r.memberId !== 'u_lea' && r.outcome === 'applied').memberId;
  const firstState = (await call(newStudent, 'GET', '/api/data')).body;
  assert.equal(firstState.rev, 1);
  assert.equal(firstState.state.routines[0].name, 'Full body');
  const assignedData = fs.readFileSync(dataFile, 'utf8');
  const studentState = JSON.parse(assignedData);
  assert.deepEqual(studentState.workouts, historicalWorkouts);
  assert.ok(studentState.routines.some(r => r.name === 'Full body'));
  assert.equal((await call('u_lea', 'POST', '/api/sharing/disconnect', { id: lea })).status, 200);
  assert.equal((await accept(waiting)).status, 200);
  assert.equal((await call('u_marco', 'GET', '/api/trainer/member?id=u_lea')).status, 403);
  assert.equal((await call('u_lea', 'GET', '/api/data')).status, 200);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), assignedData);

  const waitingMember = assigned.body.results.find(r => r.outcome === 'skipped').memberId;
  const unreadable = path.join(dataDir, `state-${waitingMember}.json`);
  fs.writeFileSync(unreadable, '{');
  const blocked = await call('u_marco', 'POST', '/api/trainer/assign', { memberIds: [waitingMember], routineId: 'm1' });
  assert.equal(blocked.body.results[0].reason, 'state-unreadable');
  assert.equal(fs.readFileSync(unreadable, 'utf8'), '{');
});

test('TRAINERS off: every new route is a 404 the app can read, config says nothing', async t => {
  const { call } = await start(t, { TRAINERS: '' });
  assert.equal((await call('u_lea', 'GET', '/api/config')).body.trainers, undefined);
  for (const [m, p] of [['GET', '/api/sharing'], ['POST', '/api/sharing/code'], ['GET', '/api/trainer'], ['POST', '/api/trainer/codes'], ['GET', '/api/admin/gyms'], ['POST', '/api/admin/gyms/new'], ['POST', '/api/admin/user/trainer/seats']]) {
    const r = await call(m === 'GET' ? 'u_lea' : 'u_admin', m, p, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 404, p); assert.equal(r.body.code, 'trainers-off', p);
  }
  assert.equal((await call(null, 'GET', '/api/sharing')).status, 404);
});

test('budgets and code guessing: 20 codes a day, wrong codes pause the account', async t => {
  const { call } = await start(t);
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  for (let i = 0; i < 20; i++) assert.equal((await call('u_marco', 'POST', '/api/trainer/codes', {})).status, 200);
  const over = await call('u_marco', 'POST', '/api/trainer/codes', {});
  assert.equal(over.status, 429); assert.equal(over.body.code, 'rate-limited'); assert.ok(+over.headers.get('retry-after') > 0);
  const good = (await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_lena', free: true }), await call('u_lena', 'POST', '/api/trainer/codes', {})).body.code;
  // A code whose trainer lost the role is as dead as an expired one, and comes back with the role.
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_lena', free: false });
  assert.equal((await call('u_lea', 'POST', '/api/sharing/code', { code: good })).body.code, 'code-invalid');
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_lena', free: true });
  assert.equal((await call('u_lea', 'POST', '/api/sharing/code', { code: good })).status, 200);
  // Ten wrong codes are free, then the caller waits, even for a right one.
  // The address already has one wrong code (the dead one above): ten more and it is paused.
  for (let i = 0; i < 10; i++) {
    const r = await call('u_tim', 'POST', '/api/sharing/code', { code: 'TR-AAAAA-AAAA' + 'BCDEFGHJKLM'[i] });
    assert.equal(r.status, 404); assert.equal(r.body.code, 'code-invalid');
  }
  const paused = await call('u_tim', 'POST', '/api/sharing/code', { code: good });
  assert.equal(paused.status, 429); assert.equal(paused.body.code, 'code-paused');
  // The address is paused too (both test accounts call from 127.0.0.1), so a second account is no way around it.
  assert.equal((await call('u_lea', 'POST', '/api/sharing/code', { code: good })).body.code, 'code-paused');
});

test('ADMIN_DATA_VIEW off: the drill-down and the list are numbers only', async t => {
  const { call } = await start(t);
  const d = (await call('u_admin', 'GET', '/api/admin/user?id=u_lea')).body;
  assert.equal(d.data_view, false);
  assert.deepEqual(d.counts, { workouts: 1, bodyweight: 1, measurements: 0, routines: 1 });
  assert.ok(d.bytes > 0);
  for (const k of ['workouts', 'bodyweight', 'routines']) assert.equal(d[k], undefined, k);
  assert.equal(JSON.stringify(d).includes('68.4'), false);
  assert.equal(JSON.stringify(d).includes('Push A'), false);
  const list = (await call('u_admin', 'GET', '/api/admin/users')).body;
  assert.equal(list.data_view, false);
  const lea = list.users.find(u => u.id === 'u_lea');
  assert.equal(lea.workouts, 1); assert.equal('lastWorkout' in lea, false);
});

test('ADMIN_DATA_VIEW on: the old drill-down, and every look is logged for the admin and the member', async t => {
  const { call, dataDir } = await start(t, { ADMIN_DATA_VIEW: 'on' });
  const d = (await call('u_admin', 'GET', '/api/admin/user?id=u_lea')).body;
  assert.equal(d.data_view, true);
  assert.equal(d.workouts[0].name, 'Push A');
  assert.equal(d.bodyweight[0].w, 68.4);
  assert.equal((await call('u_admin', 'GET', '/api/admin/users')).body.users.find(u => u.id === 'u_lea').lastWorkout, '2026-11-01');
  const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(audit.filter(e => e.ev === 'admin.data-view').length, 2);
  assert.equal(audit.find(e => e.ev === 'admin.data-view' && e.tgt).tgt, 'u_lea');
  const mine = (await call('u_lea', 'GET', '/api/sharing/log')).body.log;
  assert.equal(mine[0].ev, 'data.admin-view'); assert.equal(mine[0].actor.name, 'Adam');
  // Not an admin: still 403.
  assert.equal((await call('u_tim', 'GET', '/api/admin/user?id=u_lea')).status, 403);
});
