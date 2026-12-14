import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort, eventually, pendingAsaasEvents } from './helpers.mjs';

const ORIGIN = 'https://budboost.test';
const DAY = '2026-12-12';
const QUOTA = '/api/workouts/daily-quota';
const PLAN = { id: 'essencial', label: 'Essencial', kind: 'individual', credits: 0, amountCents: 1990 };
const PLUS = { id: 'plus', label: 'Plus', kind: 'individual', credits: 60, amountCents: 2990 };
const WEBHOOK_TOKEN = 'fixture-not-used-for-live-calls-123';
const FREE_ACCESS = { tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null };
const workout = (id, d, ...exercises) => ({
  id, d, entries: exercises.map(exercise => ({ id: exercise, sets: [{ w: 10, r: 8, done: true }] })),
});
const writeId = snapshot => snapshot.wid || snapshot.state?._wid;
const revisionOf = snapshot => ({
  baseRev: snapshot.rev, ...(writeId(snapshot) ? { baseWid: writeId(snapshot) } : {}),
});

async function start(t, { initialFreeState, billingUnavailable = false, buddyEnabled = false, pilotEnabled = true,
  checkoutFixture = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-app-access-'));
  const secret = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const paidThrough = now + 3_600_000;
  const users = ['free', 'paid', 'expired', 'outside'].map(id => ({ id, name: id }));
  fs.writeFileSync(path.join(dataDir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  if (initialFreeState) fs.writeFileSync(path.join(dataDir, 'state-free.json'), JSON.stringify(initialFreeState));
  const billing = path.join(dataDir, 'billing');
  fs.mkdirSync(billing);
  const orders = [['paid', paidThrough], ['expired', now - 60_000]].map(([uid, expiresAt]) => ({
    id: uid, userId: uid, groupId: null, plan: PLAN,
    payments: [{ id: 'payment-' + uid, status: 'paid', startsAt: now - 7_200_000, expiresAt }],
  }));
  fs.writeFileSync(path.join(billing, 'buddy-subscriptions-sandbox.json'),
    billingUnavailable ? '{' : JSON.stringify({ v: 1, orders, events: [] }));
  const providerFile = path.join(dataDir, 'provider.mjs');
  const providerStateFile = path.join(dataDir, 'provider-state.json');
  const clockFile = path.join(dataDir, 'clock');
  if (checkoutFixture) fs.writeFileSync(providerFile, `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const output = path.join(process.env.DATA_DIR, 'checkout.json');
    const clock = path.join(process.env.DATA_DIR, 'clock');
    const providerState = path.join(process.env.DATA_DIR, 'provider-state.json');
    Date.now = () => Number(readFileSync(clock, 'utf8'));
    globalThis.fetch = async (href, options) => {
      const url = new URL(href);
      assert.equal(url.origin, 'https://api-sandbox.asaas.com');
      if (options.method === 'POST' && url.pathname === '/v3/checkouts') {
        const created = JSON.parse(options.body);
        assert.equal(created.items[0].value, ${PLAN.amountCents / 100});
        assert.equal(created.subscription.cycle, 'MONTHLY');
        writeFileSync(output, JSON.stringify(created), { flag: 'wx' });
        return Response.json({ id: 'checkout_essencial' });
      }
      const checkout = JSON.parse(readFileSync(output, 'utf8'));
      if (options.method === 'GET' && url.pathname === '/v3/subscriptions/sub_essencial') return Response.json({
        id: 'sub_essencial', externalReference: checkout.externalReference,
        status: 'ACTIVE', cycle: 'MONTHLY', billingType: 'CREDIT_CARD', value: ${PLAN.amountCents / 100},
      });
      if (options.method === 'GET' && url.pathname === '/v3/payments') {
        assert.equal(url.searchParams.get('checkoutSession'), 'checkout_essencial');
        return Response.json({ data: [], hasMore: false });
      }
      if (options.method === 'GET' && url.pathname === '/v3/payments/pay_essencial') {
        const state = JSON.parse(readFileSync(providerState, 'utf8'));
        if (state.unavailable) return new Response(null, { status: 503 });
        return Response.json({
          id: 'pay_essencial', externalReference: checkout.externalReference, checkoutSession: 'checkout_essencial',
          subscription: 'sub_essencial', status: 'CONFIRMED', billingType: 'CREDIT_CARD', value: ${PLAN.amountCents / 100},
          dueDate: checkout.subscription.nextDueDate, paymentDate: checkout.subscription.nextDueDate, ...state.payment,
        });
      }
      throw new Error('Unexpected destination in the Asaas fixture');
    };
  `);
  const setProviderState = state => fs.writeFileSync(providerStateFile, JSON.stringify(state));
  if (checkoutFixture) setProviderState({});
  let child, port;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
  }
  async function restart(at = now) {
    await stop();
    if (checkoutFixture) fs.writeFileSync(clockFile, String(at));
    child = spawn(process.execPath, checkoutFixture ? ['--import', providerFile, 'server.js'] : ['server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN, RP_ID: 'budboost.test',
        BUDBOOST_APP_ACCESS_PILOT: pilotEnabled ? '1' : '0', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'free,paid,expired',
        BUDDY_ENABLED: buddyEnabled ? '1' : '0', OPENAI_API_KEY: buddyEnabled ? 'fixture-not-used-for-live-calls' : '',
        BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0',
        ASAAS_PERSONAL_SANDBOX: '0', ASAAS_BUDDY_TOPUPS_SANDBOX: '0', ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '1',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: checkoutFixture ? 'free,outside' : 'paid,expired',
        ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify(checkoutFixture ? [PLAN, PLUS] : [PLAN]),
        ASAAS_SANDBOX_API_KEY: 'fixture-not-used', ASAAS_SANDBOX_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
      },
    });
    let log = '';
    child.stdout.on('data', chunk => log += chunk);
    child.stderr.on('data', chunk => log += chunk);
    port = await boundPort(child, () => log);
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await restart();
  const session = uid => {
    const payload = uid + ':' + (now + 3_600_000) + ':0';
    return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  };
  const cookie = uid => ({ Cookie: '__Host-gymsid=' + session(uid) });
  const bearer = token => ({ Authorization: 'Bearer ' + token });
  const device = uid => bearer(session(uid));
  async function call(method, route, headers = {}, body) {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method,
      headers: { ...headers, Origin: ORIGIN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const get = headers => call('GET', '/api/data', headers);
  const put = (headers, workouts, base, sessionState = {}) => call('PUT', '/api/data', headers,
    { state: { unit: 'kg', ...sessionState, workouts }, ...(base ? revisionOf(base) : {}) });
  const pending = id => pendingAsaasEvents(dataDir, secret).find(row => row.event.id === id);
  return { bearer, call, cookie, device, get, put, paidThrough, dataDir, now, pending, restart, setProviderState };
}

test('an app access pilot account can buy Essencial while Buddy is off', async t => {
  const h = await start(t, { checkoutFixture: true });
  const route = '/api/billing/buddy/subscriptions';
  const web = h.cookie('free');
  const phone = h.device('free');
  const localCheckout = path.join(h.dataDir, 'checkout.json');
  const workoutWithThree = [workout('manual', DAY, 'ex-a', 'ex-b', 'ex-c')];
  const currentPlan = async () => (await h.call('GET', '/api/config', phone)).body;
  assert.equal((await currentPlan()).appAccess.tier, 'free');
  assert.equal((await h.put(phone, workoutWithThree)).status, 422);

  const available = await h.call('GET', route, web);
  assert.equal(available.status, 200);
  assert.deepEqual(available.body.plans, [PLAN]);
  assert.equal(available.body.subscriptions.individual.canStartCheckout, true);
  for (const [headers, plan] of [[web, PLUS], [h.cookie('outside'), PLAN], [phone, PLAN]]) {
    assert.equal((await h.call('POST', route, headers, { planId: plan.id })).status, 404);
  }
  assert.equal(fs.existsSync(localCheckout), false);

  const created = await h.call('POST', route, web, { planId: PLAN.id });
  assert.equal(created.status, 201);
  assert.match(created.body.subscriptions.individual.checkoutUrl, /checkout_essencial/);
  assert.equal((await currentPlan()).appAccess.tier, 'free');
  const checkout = JSON.parse(fs.readFileSync(localCheckout, 'utf8'));
  const event = { id: 'evt_essencial_without_buddy', event: 'PAYMENT_CONFIRMED', payment: {
    id: 'pay_essencial', externalReference: checkout.externalReference, checkoutSession: 'checkout_essencial', subscription: 'sub_essencial',
  } };
  assert.equal((await h.call('POST', '/api/billing/asaas/webhook', { 'asaas-access-token': WEBHOOK_TOKEN }, event)).status, 200);
  const paid = await currentPlan();
  assert.equal(paid.appAccess.tier, 'essential');
  assert.equal(paid.appAccess.exerciseCatalog, 'full');
  assert.equal(paid.buddy, undefined);
  assert.equal(paid.buddyProgressAnalysis, undefined);
  assert.equal((await h.put(phone, workoutWithThree)).status, 200);
  assert.equal((await h.get(web)).body.state.workouts.length, 1);
});

test('a pending Essencial refund holds the quota across devices until the provider confirms it after restart', async t => {
  const scenarios = [
    ['payment lookup unavailable', { unavailable: true }],
    ['payment detail missing its subscription', { payment: { subscription: null } }],
  ];
  for (const [name, providerState] of scenarios) await t.test(name, async t => {
    const h = await start(t, { checkoutFixture: true });
    const web = h.cookie('free');
    const phone = h.device('free');
    const readPlan = async headers => (await h.call('GET', '/api/data/rev?appAccess=1', headers)).body;
    assert.equal((await h.call('POST', '/api/billing/buddy/subscriptions', web, { planId: PLAN.id })).status, 201);
    const checkout = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'checkout.json'), 'utf8'));
    const charge = { id: 'pay_essencial', externalReference: checkout.externalReference, checkoutSession: 'checkout_essencial',
      subscription: 'sub_essencial', billingType: 'CREDIT_CARD', value: PLAN.amountCents / 100 };
    const notice = (id, event, status, minute) => h.call('POST', '/api/billing/asaas/webhook', { 'asaas-access-token': WEBHOOK_TOKEN },
      { id, event, dateCreated: `${checkout.subscription.nextDueDate} 13:${minute}:00`, payment: { ...charge, status } });
    assert.equal((await notice('paid', 'PAYMENT_CONFIRMED', 'CONFIRMED', '01')).status, 200);
    await eventually(async () => (await readPlan(phone)).appAccess.tier === 'essential');
    const history = [workout('today', DAY, 'ex-a', 'ex-b'), workout('old-paid', '2026-10-01', 'ex-x', 'ex-y', 'ex-z')];
    assert.equal((await h.put(web, history)).status, 200);
    const base = (await h.get(web)).body;

    h.setProviderState({ payment: { subscription: 'another_subscription' } });
    assert.equal((await notice('different-link', 'PAYMENT_REFUND_IN_PROGRESS', 'REFUND_IN_PROGRESS', '02')).status, 200);
    await eventually(() => !h.pending('different-link'));
    assert.equal((await readPlan(web)).appAccess.tier, 'essential');

    h.setProviderState(providerState);
    assert.equal((await notice('refund', 'PAYMENT_REFUND_IN_PROGRESS', 'REFUND_IN_PROGRESS', '03')).status, 200);
    await eventually(() => !h.pending('refund') || h.pending('refund').attempts > 0);
    const [webPlan, phonePlan] = await Promise.all([readPlan(web), readPlan(phone)]);
    const attempts = await Promise.all([
      h.put(web, [...base.state.workouts, workout('web-extra', DAY, 'ex-web')], base),
      h.put(phone, [...base.state.workouts, workout('phone-extra', DAY, 'ex-phone')], base),
    ]);
    assert.deepEqual(attempts.map(result => result.status), [422, 422]);
    assert.ok(h.pending('refund')?.attempts > 0);
    for (const current of [webPlan, phonePlan]) {
      assert.equal(current.rev, base.rev);
      assert.equal(current.wid, writeId(base));
      assert.deepEqual(current.appAccess, { userId: 'free', ...FREE_ACCESS });
    }
    assert.deepEqual((await h.get(phone)).body, base);

    await h.restart(h.now + 6_000);
    await eventually(() => !h.pending('refund') || h.pending('refund').attempts > 1);
    assert.equal(h.pending('refund')?.attempts, 2);
    assert.deepEqual((await readPlan(phone)).appAccess, { userId: 'free', ...FREE_ACCESS });
    assert.deepEqual((await h.get(web)).body, base);

    h.setProviderState({ payment: { status: 'REFUNDED', refunds: [{ status: 'DONE', value: PLAN.amountCents / 100 }] } });
    await h.restart(h.now + 16_000);
    await eventually(() => !h.pending('refund'));
    const journal = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'billing', 'buddy-subscriptions-sandbox.json'), 'utf8'));
    const order = journal.orders.find(row => row.id === checkout.externalReference);
    assert.deepEqual(order.payments.map(row => [row.id, row.status]), [[charge.id, 'refunded']]);
    assert.equal((await notice('refund', 'PAYMENT_REFUND_IN_PROGRESS', 'REFUND_IN_PROGRESS', '03')).status, 200);
    h.setProviderState({});
    assert.equal((await notice('late-receipt', 'PAYMENT_RECEIVED', 'RECEIVED', '04')).status, 200);
    await eventually(() => !h.pending('late-receipt'));
    assert.deepEqual((await readPlan(phone)).appAccess, { userId: 'free', ...FREE_ACCESS });
    assert.deepEqual((await h.get(web)).body, base);
  });
});

test('exposes entitlements only for the authenticated pilot account and accepts paid and non-pilot history', async t => {
  const h = await start(t);
  const config = headers => h.call('GET', '/api/config', headers);
  const guest = await config();
  assert.equal(guest.status, 200);
  assert.equal(guest.headers.get('cache-control'), 'no-store');
  assert.equal('appAccess' in guest.body, false);
  assert.equal('appAccess' in (await config(h.cookie('outside'))).body, false);
  assert.deepEqual((await config(h.cookie('free'))).body.appAccess, { userId: 'free', ...FREE_ACCESS });
  assert.deepEqual((await config(h.device('free'))).body.appAccess, { userId: 'free', ...FREE_ACCESS });
  assert.deepEqual((await config(h.cookie('expired'))).body.appAccess, { userId: 'expired', ...FREE_ACCESS });
  assert.deepEqual((await config(h.cookie('paid'))).body.appAccess, {
    userId: 'paid', tier: 'essential', exerciseCatalog: 'full', dailyExerciseLimit: null, historyDays: null, expiresAt: h.paidThrough,
  });
  const three = [workout('entry', DAY, 'ex-a', 'ex-b', 'ex-c')];
  assert.equal((await h.put(h.cookie('paid'), three)).status, 200);
  assert.equal((await h.put(h.cookie('outside'), three)).status, 200);
  const expired = await h.put(h.cookie('expired'), three);
  assert.equal(expired.status, 422);
  assert.deepEqual(expired.body.conflicts, [{ date: DAY, count: 3, limit: 2, addedExerciseIds: ['ex-a', 'ex-b', 'ex-c'], workoutIds: ['entry'] }]);
});

test('advertises progress analysis only to eligible signed-in profiles', async t => {
  const h = await start(t, { buddyEnabled: true });
  const config = uid => h.call('GET', '/api/config', uid ? h.cookie(uid) : {});
  const account = uid => h.call('GET', '/api/buddy', h.cookie(uid));
  for (const uid of [null, 'free', 'expired']) {
    assert.equal((await config(uid)).body.buddyProgressAnalysis, undefined);
    if (uid) assert.equal((await account(uid)).body.progressAnalysis, undefined);
  }
  for (const uid of ['paid', 'outside']) {
    assert.equal((await config(uid)).body.buddyProgressAnalysis, true);
    assert.equal((await account(uid)).body.progressAnalysis.disclosure.provider, 'OpenAI');
  }
  assert.equal((await account('paid')).body.credits, 0);
});

test('an opted-in revision check returns only the authenticated account plan without changing the workout revision', async t => {
  const h = await start(t, { buddyEnabled: true });
  const revision = '/api/data/rev';
  const probe = revision + '?appAccess=1';
  assert.equal((await h.call('GET', probe)).status, 401);
  assert.equal((await h.call('GET', '/api/config')).body.appAccessSync, undefined);
  assert.equal((await h.put(h.cookie('paid'), [workout('saved', DAY, 'ex-a')])).status, 200);

  for (const uid of ['paid', 'free', 'expired', 'outside']) {
    const plain = await h.call('GET', revision, h.cookie(uid));
    const config = await h.call('GET', '/api/config', h.cookie(uid));
    assert.equal(config.body.appAccessSync, true);
    assert.equal(plain.body.appAccess, undefined);
    for (const headers of [h.cookie(uid), h.device(uid)]) {
      const response = await h.call('GET', probe, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(response.body, {
        ...plain.body,
        appAccess: config.body.appAccess ?? null,
        buddyProgressAnalysis: config.body.buddyProgressAnalysis === true,
      });
    }
  }
});

test('a disabled plan pilot sends explicit null to revision checks and keeps the account authenticated', async t => {
  const h = await start(t, { pilotEnabled: false, buddyEnabled: true });
  const response = await h.call('GET', '/api/data/rev?appAccess=1', h.device('paid'));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { rev: 0, appAccess: null, buddyProgressAnalysis: true });
  assert.equal((await h.call('GET', `${QUOTA}?date=${DAY}`, h.device('free'))).status, 404);
});

test('daily quota reads the same saved exercises in a browser and on a phone', async t => {
  const h = await start(t);
  const web = h.cookie('free');
  const phone = h.device('free');
  const read = (headers, day = DAY) => h.call('GET', `${QUOTA}?date=${day}`, headers);
  const initial = await read(web);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  assert.deepEqual(initial.body, { date: DAY, used: 0, limit: 2, remaining: 2, rev: 0 });
  assert.deepEqual((await read(phone)).body, initial.body);

  const tomorrow = '2026-12-13';
  const recorded = [workout('first', DAY, 1019), workout('tomorrow', tomorrow, 'ex-other-day'), {
    id: 'warmup', d: DAY, entries: [{ id: 'ex-warmup', sets: [{ done: true, phase: ' warm_up ' }] }],
  }];
  assert.equal((await h.put(web, recorded)).status, 200);
  const first = (await h.get(phone)).body;
  const usedOnce = { date: DAY, used: 1, limit: 2, remaining: 1, rev: first.rev };
  assert.deepEqual((await read(phone)).body, usedOnce);
  assert.deepEqual((await read(web, tomorrow)).body, { ...usedOnce, date: tomorrow });

  const same = workout('alias', DAY, '3841');
  const unilateral = { id: 'one-sided', d: DAY, entries: [{ id: 'ex-unilateral', sets: [{ done: false,
    sides: { L: { w: 10, r: 6, done: true }, R: { w: 10, r: 6, done: false } } }] }] };
  assert.equal((await h.put(phone, [...first.state.workouts, same, unilateral], first)).status, 200);
  const saved = (await h.get(web)).body;
  const full = { date: DAY, used: 2, limit: 2, remaining: 0, rev: saved.rev };
  assert.deepEqual((await read(web)).body, full);
  assert.deepEqual((await read(phone)).body, full);
  assert.equal((await h.put(web, [...saved.state.workouts, workout('extra', DAY, 'ex-extra')], saved)).status, 422);
  assert.deepEqual((await read(web)).body, full);
});

test('daily quota stays private, validates dates and reads retained usage after a plan expires', async t => {
  const h = await start(t);
  const query = `${QUOTA}?date=${DAY}`;
  assert.equal((await h.call('GET', query)).status, 401);
  for (const uid of ['paid', 'outside']) assert.equal((await h.call('GET', query, h.cookie(uid))).status, 404);
  const web = h.cookie('free');
  for (const suffix of ['', '?date=', '?date=2026-02-29', '?date=2026-12-12T00:00:00Z', `?date=${DAY}&date=${DAY}`]) {
    const invalid = await h.call('GET', QUOTA + suffix, web);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'date-invalid');
  }
  const previousPlan = { workouts: [workout('kept', DAY, 'ex-a', 'ex-b', 'ex-c'), workout('legacy', '2026-02-30', 'ex-z')], _rev: 9 };
  fs.writeFileSync(path.join(h.dataDir, 'state-expired.json'), JSON.stringify(previousPlan));
  const expired = await h.call('GET', query, h.cookie('expired'));
  assert.equal(expired.status, 200);
  assert.deepEqual(expired.body, { date: DAY, used: 3, limit: 2, remaining: 0, rev: 9 });
  assert.deepEqual((await h.call('GET', query + '&userId=expired', web)).body, { date: DAY, used: 0, limit: 2, remaining: 2, rev: 0 });
  assert.deepEqual((await h.call('GET', `${QUOTA}?date=2028-02-29`, h.device('expired'))).body,
    { date: '2028-02-29', used: 0, limit: 2, remaining: 2, rev: 9 });

  const freeFile = path.join(h.dataDir, 'state-free.json');
  for (const invalid of ['{', 'null', '[]', '{"workouts":"invalid"}']) {
    fs.writeFileSync(freeFile, invalid);
    const response = await h.call('GET', query, web);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'state-unreadable');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(fs.readFileSync(freeFile, 'utf8'), invalid);
  }
});

test('equal revisions race safely and the rebased third completed exercise leaves no change', async t => {
  const h = await start(t);
  const web = h.cookie('free');
  const phone = h.device('free');
  const first = workout('first', DAY, 1019);
  assert.equal((await h.put(web, [first])).status, 200);
  const snapshot = (await h.get(web)).body;
  const sim = [workout('web', DAY, 'ex-b'), workout('phone', DAY, 'ex-c')];
  const results = await Promise.all([
    h.put(web, [first, sim[0]], snapshot),
    h.put(phone, [first, sim[1]], snapshot),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const after = (await h.get(web)).body;
  const lost = sim[results.findIndex(result => result.status === 409)];
  const rebase = await h.put(phone, [...after.state.workouts, lost], after);
  assert.equal(rebase.status, 422);
  assert.deepEqual(rebase.body, {
    error: 'Limite de exercícios do plano atingido.',
    code: 'workout-daily-limit',
    conflicts: [{ date: DAY, count: 3, limit: 2, addedExerciseIds: [lost.entries[0].id], workoutIds: [lost.id] }],
    rev: after.rev, wid: writeId(after),
  });
  assert.deepEqual((await h.get(web)).body, after);

  const alias = workout('same-exercise', DAY, '3841');
  assert.equal((await h.put(web, [...after.state.workouts, alias], after)).status, 200);
  const aliasesSaved = (await h.get(web)).body;
  const legacyRequest = await h.put(phone, [alias]);
  assert.equal(legacyRequest.status, 428);
  assert.equal(legacyRequest.body.code, 'workout-revision-required');
  assert.equal(legacyRequest.body.rev, aliasesSaved.rev);
  assert.equal(legacyRequest.body.wid, writeId(aliasesSaved));
  assert.deepEqual((await h.get(web)).body, aliasesSaved);
  assert.equal((await h.put(phone, aliasesSaved.state.workouts, null, { unit: 'lb' })).status, 200);
});

test('a quota rejection identifies only the moved and edited workouts on their corresponding dates', async t => {
  const h = await start(t);
  const web = h.cookie('free');
  const phone = h.device('free');
  const firstDay = '2026-10-05';
  const secondDay = '2026-10-06';
  const move = workout(7, '2026-10-07', '0426');
  const edit = workout('edit', secondDay, '0025');
  const warmup = workout('already-on-first-day', firstDay, '0025');
  warmup.entries.push({ id: '0426', sets: [{ done: true, phase: 'warmup' }] });
  const records = [warmup, workout('keep-first', firstDay, '0047'),
    edit, workout('keep-second', secondDay, '0047'), move];
  assert.equal((await h.put(web, records)).status, 200);
  const base = (await h.get(phone)).body;
  const attempted = structuredClone(base.state.workouts);
  attempted.find(w => w.id === 7).d = firstDay;
  attempted.find(w => w.id === 'edit').entries.push({ id: '0251', sets: [{ done: true }] });
  const rejected = await h.put(phone, attempted, base);
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.body.conflicts, [
    { date: firstDay, count: 3, limit: 2, addedExerciseIds: ['0426'], workoutIds: [7] },
    { date: secondDay, count: 3, limit: 2, addedExerciseIds: ['0251'], workoutIds: ['edit'] },
  ]);
  assert.deepEqual((await h.get(web)).body, base);

  for (const extra of [workout('x'.repeat(129), firstDay, '0426'), workout(2 ** 54, firstDay, '0426')]) {
    const legacy = await h.put(phone, [...attempted, extra], base);
    assert.equal(legacy.status, 422);
    assert.deepEqual(legacy.body.conflicts[0], { date: firstDay, count: 3, limit: 2, addedExerciseIds: ['0426'] });
  }
  const many = Array.from({ length: 20 }, (_, index) => workout(`extra-${index}`, firstDay, '0426'));
  const bounded = await h.put(phone, [...attempted, ...many], base);
  assert.equal(bounded.status, 422);
  assert.deepEqual(bounded.body.conflicts[0], { date: firstDay, count: 3, limit: 2, addedExerciseIds: ['0426'] });
  assert.deepEqual(bounded.body.conflicts[1].workoutIds, ['edit']);

  const corrected = attempted.map(w => w.id === 7 ? { ...w, d: '2026-10-08' } : w.id === 'edit' ? { ...w, d: '2026-10-09' } : w);
  assert.equal((await h.put(phone, corrected, base)).status, 200);
  const saved = (await h.get(web)).body.state.workouts;
  assert.deepEqual(saved.map(w => [w.id, w.d]), corrected.map(w => [w.id, w.d]));
  assert.equal(saved.find(w => w.id === 'edit').entries.length, 2);
});

test('undated history stays editable while new or expanded undated workouts require a calendar date', async t => {
  const old = workout('undated', '2026-02-30', 'ex-a');
  const initialFreeState = { unit: 'kg', workouts: [old], _rev: 4, _wid: '70ece00bcc495049' };
  const h = await start(t, { initialFreeState });
  const web = h.cookie('free');
  const initial = (await h.get(web)).body;
  assert.equal((await h.put(web, [{ ...old, name: 'Corrigido' }], initial)).status, 200);
  const saved = (await h.get(web)).body;
  const more = workout('undated', old.d, 'ex-a', 'ex-b');
  const extra = await h.put(web, [more, workout('new', '2027-02-29')], saved);
  assert.equal(extra.status, 422);
  assert.equal(extra.body.code, 'workout-date-invalid');
  assert.deepEqual(extra.body.conflicts, [
    { workoutId: 'undated', reason: 'new-completed-work' },
    { workoutId: 'new', reason: 'new-workout' },
  ]);
  assert.equal(extra.body.rev, saved.rev);
  assert.equal(extra.body.wid, writeId(saved));
  assert.deepEqual((await h.get(web)).body, saved);
  assert.equal((await h.put(web, [{ ...more, d: DAY }], saved)).status, 200);
});

test('a token allowed to apply workouts shares its owner quota and current revision', async t => {
  const h = await start(t);
  const web = h.cookie('free');
  assert.equal((await h.put(web, [workout('web', DAY, 'ex-a', 'ex-b')])).status, 200);
  const minted = await h.call('POST', '/api/tokens', web, { name: 'Test', scopes: { workouts: 'apply' } });
  assert.equal(minted.status, 200);
  const token = h.bearer(minted.body.token);
  assert.equal('appAccess' in (await h.call('GET', '/api/config', token)).body, false);
  assert.equal((await h.call('GET', `${QUOTA}?date=${DAY}`, token)).status, 401);
  const current = (await h.call('GET', '/api/token/data', token)).body;
  const res = await h.call('PUT', '/api/token/data', token, {
    state: { ...current.state, workouts: [...current.state.workouts, workout('token', DAY, 'ex-c')] }, ...revisionOf(current),
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.code, 'workout-daily-limit');
  assert.equal(res.body.wid, current.wid);
  assert.equal('state' in res.body, false);
  assert.deepEqual((await h.call('GET', '/api/token/data', token)).body, current);
});

test('unreadable billing leaves pilot workouts intact and other profiles usable', async t => {
  const h = await start(t, { billingUnavailable: true });
  const web = h.cookie('paid');
  const config = await h.call('GET', '/api/config', web);
  assert.equal(config.status, 503);
  assert.equal(config.body.code, 'app-access-unavailable');
  const quota = await h.call('GET', `${QUOTA}?date=${DAY}`, web);
  assert.equal(quota.status, 503);
  assert.equal(quota.body.code, 'app-access-unavailable');
  assert.deepEqual((await h.call('GET', '/api/data/rev?appAccess=1', web)).body, { rev: 0 });
  assert.equal((await h.put(web, [workout('entry', DAY, 'ex-a')])).status, 503);
  assert.equal((await h.get(web)).body.rev, 0);
  assert.equal((await h.put(h.cookie('outside'), [workout('entry', DAY, 'ex-a')])).status, 200);
});
