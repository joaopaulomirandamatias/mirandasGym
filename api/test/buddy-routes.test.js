import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deriveKey, open } from '../integrations/crypto.js';
import { answerBuddy } from '../coach/buddy/index.js';
import { createBuddyRoutes } from '../coach/buddy/routes.js';
import { createBuddyStore } from '../coach/buddy/store.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const answer = { ok: true, answer: 'Comece com uma caminhada curta.', sources: [{ title: 'Guia', url: 'https://www.who.int/' }] };
const providerUsage = { model: 'gpt-test', serviceTier: 'default', inputTokens: 1200, outputTokens: 180,
  cachedInputTokens: 300, cacheWriteTokens: null };
const balance = 3;
const question = 'Como começar a caminhar?';

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-buddy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const users = new Map(['admin', 'ana', 'caio'].map(id => [id, { id }]));
  const calls = [];
  let time = 1_750_000_000_000;
  const now = () => time;
  const json = (res, status, body, headers) => Object.assign(res, { status, body, headers });
  const readSession = req => users.get(req.userId);
  const make = (overrides = {}) => createBuddyRoutes({
    dir, secret: 'test-secret-for-encryption', now, json, enabled: true,
    readBody: async req => req.body || {},
    readSession,
    requireAdmin(req, res) {
      if (readSession(req)?.id === 'admin') return users.get('admin');
      json(res, readSession(req) ? 403 : 401, { error: 'forbidden' });
    },
    userById: uid => users.get(uid),
    async answer(input, args) {
      calls.push(input);
      return options.answer ? options.answer(input, args) : answer;
    },
    ...overrides
  });
  function on(api) {
    return async (route, userId = 'ana', body, url = route.split(' ')[1]) => {
      const res = {};
      await api.routes[route]({ userId, body, url }, res);
      return res;
    };
  }

  const api = make(options.routes);
  const call = on(api);
  const id = () => time + '-' + randomUUID();
  const status = (userId = 'ana') => call('GET /api/buddy', userId).then(res => res.body);
  const provision = (input = {}, actor = 'admin') => call('POST /api/admin/buddy/access', actor, { userId: 'ana', plan: 'buddy', credits: balance, ...input });
  const consent = (input = {}, userId = 'ana') => call('POST /api/buddy/consent', userId, { accepted: true, version: 1, ...input });
  const chat = (input = {}, userId = 'ana') => call('POST /api/buddy/chat', userId, { requestId: id(), question, ...input });
  return { api, call, calls, status, provision, consent, chat, make, on, users, dir, id, now, advance: ms => { time += ms; } };
}

test('Buddy enforces authentication, enabled flag, plan, current consent and sufficient credits', async t => {
  const s = setup(t);
  assert.equal((await s.call('GET /api/buddy', 'unknown')).status, 401);
  assert.equal((await s.chat({}, 'unknown')).status, 401);
  assert.equal((await s.provision({}, 'ana')).status, 403);
  assert.equal((await s.chat({ plan: 'buddy', credits: balance })).body.code, 'plan-required');
  assert.equal((await s.provision({ credits: -1 })).status, 400);
  assert.equal((await s.provision({ userId: 'missing' })).status, 404);
  assert.equal((await s.provision()).status, 200);
  assert.equal((await s.consent({ version: 0 })).body.code, 'consent-changed');
  assert.equal((await s.chat()).body.code, 'consent-required');
  assert.equal((await s.consent()).status, 200);
  assert.equal((await s.on(s.make({ enabled: false }))('POST /api/buddy/chat', 'ana', {})).body.code, 'buddy-off');
  assert.equal((await s.provision({ credits: 0 })).status, 200);
  assert.equal((await s.chat()).body.code, 'insufficient-credits');
  assert.equal((await s.provision({ expiresAt: s.now() })).status, 200);
  assert.equal((await s.chat()).body.code, 'plan-required');
  assert.deepEqual(s.calls, []);
});

test('admin reads only entitlement fields and rejects concurrent access changes and debits', async t => {
  const events = [];
  const expiresAt = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
  const s = setup(t, { routes: { audit: (req, event, details) => events.push({ event, ...details }) } });
  const endpoint = '/api/admin/buddy/access';
  const access = (userId = 'ana', admin = 'admin') => s.call('GET ' + endpoint, admin, undefined, endpoint + '?userId=' + userId);
  assert.equal((await access('ana', 'unknown')).status, 401);
  assert.equal((await access('ana', 'ana')).status, 403);
  assert.equal((await access('', 'admin')).body.code, 'invalid-user');
  assert.equal((await access('missing')).status, 404);
  assert.deepEqual((await access()).body, { plan: 'none', credits: 0, expiresAt: null, spentCredits: 0, accessVersion: 0 });
  assert.equal((await s.provision({ expectedAccessVersion: -1 })).status, 400);
  assert.equal((await s.provision({ expiresAt: expiresAt + 1 })).status, 400);

  const changes = await Promise.all([
    s.provision({ expectedAccessVersion: 0, expiresAt }),
    s.provision({ expectedAccessVersion: 0, expiresAt, credits: 12 })
  ]);
  const saved = changes.find(result => result.status === 200);
  const stale = changes.find(result => result.status === 409);
  assert.equal(saved.body.accessVersion, 1);
  assert.equal(saved.body.expiresAt, expiresAt);
  assert.deepEqual(stale.body, { ...saved.body, code: 'access-changed', error: 'O acesso ou o saldo mudou desde a consulta.' });
  assert.deepEqual((await access()).body, saved.body);

  await s.consent();
  assert.equal((await s.chat()).status, 200);
  const debited = await access();
  assert.deepEqual(debited.body, { ...saved.body, credits: saved.body.credits - 1, spentCredits: 1, accessVersion: 2 });
  assert.equal((await s.provision({ expectedAccessVersion: saved.body.accessVersion })).body.code, 'access-changed');
  assert.equal((await s.provision({ expectedSpentCredits: 0 })).body.code, 'balance-changed');

  const reopened = s.on(s.make());
  assert.deepEqual((await reopened('GET ' + endpoint, 'admin', undefined, endpoint + '?userId=ana')).body, debited.body);
  assert.deepEqual(events, [{ event: 'admin.buddy.access', user: { id: 'admin' }, target: { id: 'ana' } }]);
});

test('one durable reservation and debit survive concurrent sends, retries, and restart', async t => {
  let provide;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const s = setup(t, { answer: () => { signalStarted(); return new Promise(resolve => { provide = resolve; }); } });
  await s.provision({ credits: 1 });
  await s.consent();
  const acceptedAt = s.now();
  const requestId = s.id();
  const pending = s.chat({ requestId });
  await started;
  assert.deepEqual(await s.api.readActivity('ana'), [{
    createdAt: s.now(), kind: 'chat', conversationStarted: true, conversationId: requestId,
  }]);
  assert.equal((await s.status()).credits, 0);
  assert.equal((await s.status()).spentCredits, 0);
  const endpoint = '/api/admin/buddy/access';
  const committed = await s.call('GET ' + endpoint, 'admin', undefined, endpoint + '?userId=ana');
  assert.equal(committed.body.credits, 1);
  assert.equal((await s.chat({ requestId })).body.code, 'pending');
  assert.equal((await s.chat()).body.code, 'pending');
  assert.equal((await s.chat({ requestId, question: 'Outra pergunta' })).body.code, 'request-conflict');
  assert.equal((await s.provision({ credits: 7 })).body.code, 'pending');
  s.advance(1);
  provide(answer);

  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.body.replayed, false);
  assert.equal(res.body.message.answer, answer.answer);
  assert.equal(res.body.message.feedback, null);
  assert.equal((await s.status()).spentCredits, 1);
  assert.equal((await s.status()).history.length, 1);
  assert.deepEqual((await s.status('caio')).history, []);
  assert.equal((await s.chat({ requestId }, 'caio')).body.code, 'plan-required');

  const afterRestart = s.make();
  const restarted = s.on(afterRestart);
  const replay = await restarted('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { ...res.body, replayed: true });
  assert.equal((await s.provision({ credits: 7, expectedSpentCredits: 0 })).body.code, 'balance-changed');
  assert.equal(s.calls.length, 1);
  assert.deepEqual(await afterRestart.readActivity('ana'), [{
    createdAt: acceptedAt, kind: 'chat', conversationStarted: true, conversationId: requestId, completedAt: s.now(), providerSettledAt: s.now(),
  }]);
  assert.deepEqual(await afterRestart.readActivity('ana', acceptedAt), [{
    createdAt: acceptedAt, kind: 'chat', conversationStarted: true, conversationId: requestId,
  }], 'a later completion must not appear in an earlier snapshot');
  assert.deepEqual(await afterRestart.readActivity('ana', s.now() + 30 * DAY), [{
    createdAt: acceptedAt, kind: 'chat', conversationStarted: true, conversationId: requestId, completedAt: s.now(), providerSettledAt: s.now(),
  }], 'a completion in the window survives an earlier start');
  const evidence = await afterRestart.readMetricsEvidence('ana');
  assert.deepEqual(evidence.creditRows, [{ wallet: 'manual', status: 'matched' }]);
  assert.equal(evidence.creditPartial, false);
});

test('errors refund credits and filter the provider details from responses and history', async t => {
  let fail = 'exception';
  const s = setup(t, { answer: (_input, { onDispatch, onUsage }) => {
    onDispatch();
    if (fail === 'exception') {
      onUsage(providerUsage);
      throw new Error('provider details');
    }
    return { ok: false, code: 'timeout', stderr: 'provider timeout details' };
  } });
  await s.provision();
  await s.consent();
  const requestId = s.id();
  const rejected = await s.chat({ requestId });
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.credits, balance);
  assert.equal(JSON.stringify(rejected).includes('provider details'), false);
  assert.equal((await s.chat({ requestId })).body.code, 'provider-error');
  assert.equal(s.calls.length, 1);
  fail = 'timeout';
  assert.equal((await s.chat()).status, 504);
  assert.equal((await s.status()).spentCredits, 0);
  assert.deepEqual((await s.status()).history, []);
  const measured = await s.api.readActivity('ana');
  assert.equal(measured.length, 2);
  assert.deepEqual(measured[0].provider, { dispatchedAt: s.now(), usage: { ...providerUsage, observedAt: s.now() } });
  assert.deepEqual(measured[1].provider, { dispatchedAt: s.now() });
  assert.ok(measured.every(row => row.providerSettledAt === s.now() && row.completedAt === undefined));
});

const analysisWeek = { period: 'week', start: '2025-06-09', timeZone: 'UTC', accepted: true, version: 1 };
const analysisWorkouts = [
  { d: '2025-06-03', privateNote: 'comparação privada' },
  { d: '2025-06-11', start: 10, end: 90_010, entries: [{ name: 'exercício privado', weight: 50 }] },
  { d: '2025-06-11', note: 'registro privado' },
  { d: '2025-06-16', start: 10, end: 50_000 },
];
const analysisFacts = {
  period: 'week', from: '2025-06-09', through: '2025-06-15', activeDays: 1, sessions: 2, recordedMinutes: 1,
  comparison: { days: 7, current: { from: '2025-06-09', to: '2025-06-15', sessions: 2 },
    previous: { from: '2025-06-02', to: '2025-06-08', sessions: 1 } },
};
const askProgress = (s, progressReport = analysisWeek, requestId = s.id(), uid = 'ana') =>
  s.call('POST /api/buddy/chat', uid, { requestId, progressReport });

test('conversation starts use gaps between accepted chat turns, excluding rejected sends and progress analyses', async t => {
  let result = answer;
  const s = setup(t, {
    answer: () => result,
    routes: { readTrainingState: () => ({ workouts: analysisWorkouts }) },
  });
  const start = s.now();
  assert.equal((await s.chat()).body.code, 'plan-required');
  assert.deepEqual(await s.api.readActivity('ana'), []);
  await s.provision();
  await s.consent();
  const first = await s.chat();
  assert.equal(first.status, 200);
  s.advance(29 * 60_000);
  result = { ok: false, code: 'timeout' };
  assert.equal((await s.chat()).status, 504);
  s.advance(1);
  result = answer;
  const analysis = await askProgress(s);
  assert.equal(analysis.status, 200);
  assert.equal(analysis.body.message.feedback, null);
  assert.equal((await s.call('PUT /api/buddy/feedback', 'ana', {
    requestId: analysis.body.message.requestId, rating: 'useful',
  })).status, 200);
  s.advance(30 * 60_000 - 1);
  const next = await s.chat();
  assert.equal(next.status, 200);
  assert.deepEqual(await s.api.readActivity('ana'), [
    { createdAt: start, kind: 'chat', conversationStarted: true, conversationId: first.body.message.requestId,
      completedAt: start, providerSettledAt: start },
    { createdAt: start + 29 * 60_000, kind: 'chat', conversationStarted: false, conversationId: first.body.message.requestId,
      providerSettledAt: start + 29 * 60_000 },
    { createdAt: start + 29 * 60_000 + 1, kind: 'analysis', conversationStarted: false,
      completedAt: start + 29 * 60_000 + 1, providerSettledAt: start + 29 * 60_000 + 1, rating: 'useful' },
    { createdAt: s.now(), kind: 'chat', conversationStarted: true, conversationId: next.body.message.requestId,
      completedAt: s.now(), providerSettledAt: s.now() },
  ]);
});

test('provider metering survives restart and recovers a transient write failure without changing the charge', async t => {
  let callbacks, complete, appointed;
  const started = new Promise(resolve => { appointed = resolve; });
  const priced = [];
  const price = { version: 'buddy-rate-fixture', costNanoUsd: 923 };
  const s = setup(t, {
    routes: { priceProviderUsage: (usage, dispatchedAt) => { priced.push([usage, dispatchedAt]); return price; } },
    answer: (_input, args) => {
      callbacks = args;
      appointed();
      return new Promise(resolve => { complete = resolve; });
    },
  });
  await s.provision();
  await s.consent();
  const initialAt = s.now();
  const requestId = s.id();
  const response = s.chat({ requestId });
  await started;
  s.advance(1);
  const dispatchedAt = s.now();
  callbacks.onDispatch();
  assert.deepEqual((await s.make().readActivity('ana'))[0].provider, { dispatchedAt });
  s.advance(1);
  const observedAt = s.now();
  const writeFailure = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('meter fixture write failure'), { code: 'EIO' });
  });
  callbacks.onDispatch();
  callbacks.onUsage(null);
  callbacks.onUsage({ ...providerUsage, privateData: 'discard' });
  callbacks.onUsage({ ...providerUsage, inputTokens: 12_000 });
  writeFailure.mock.restore();
  assert.deepEqual(priced, [[providerUsage, dispatchedAt]]);
  assert.deepEqual((await s.api.readActivity('ana'))[0].provider, { dispatchedAt });
  s.advance(1);
  complete(answer);
  const first = await response;
  assert.equal(first.status, 200);
  const reopened = s.make();
  const replay = await s.on(reopened)('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.deepEqual(replay.body, { ...first.body, replayed: true });
  for (const message of [first.body.message, replay.body.message, (await s.status()).history[0]]) {
    assert.equal(Object.hasOwn(message, 'provider'), false);
    assert.equal(Object.hasOwn(message, 'conversationId'), false);
  }
  assert.deepEqual(await reopened.readActivity('ana'), [{ createdAt: initialAt, kind: 'chat', conversationStarted: true,
    conversationId: requestId, provider: { dispatchedAt, usage: { ...providerUsage, observedAt }, price },
    providerSettledAt: s.now(), completedAt: s.now() }]);
  const beforeUsage = (await reopened.readActivity('ana', dispatchedAt))[0];
  assert.deepEqual(beforeUsage.provider, { dispatchedAt });
  assert.equal(Object.hasOwn(beforeUsage, 'providerSettledAt'), false);
  assert.equal(Object.hasOwn((await reopened.readActivity('ana', initialAt))[0], 'provider'), false);
  assert.equal((await s.status()).spentCredits, 1);
  assert.equal(s.calls.length, 1);
});

test('provider events keep their own 30-day window and do not extend eligibility for feedback', async t => {
  const s = setup(t, { answer: (_input, { onDispatch }) => {
    s.advance(1);
    onDispatch();
    return { code: 'timeout' };
  } });
  await s.provision();
  await s.consent();
  const acceptedAt = s.now();
  const requestId = s.id();
  assert.equal((await s.chat({ requestId })).status, 504);
  const dispatchedAt = s.now();
  s.advance(30 * DAY);
  await s.consent(); // A real write exercises physical pruning at the exact lower boundary.
  assert.deepEqual(await s.api.readActivity('ana'), [{ createdAt: acceptedAt, kind: 'chat', conversationStarted: true,
    conversationId: requestId, providerSettledAt: dispatchedAt, provider: { dispatchedAt } }]);
  assert.deepEqual(await s.api.readActivity('ana', s.now() + 1), []);

  const reopened = s.make({ answer: () => answer });
  const call = s.on(reopened);
  const secondId = s.id();
  assert.equal((await call('POST /api/buddy/chat', 'ana', { requestId: secondId, question })).status, 200);
  const store = createBuddyStore({ dir: s.dir, secret: 'test-secret-for-encryption', now: s.now });
  const state = store.readPersisted('ana');
  const entry = state.activity.find(row => row.requestId === secondId);
  entry.provider = { dispatchedAt: entry.createdAt, usage: { ...providerUsage, observedAt: entry.completedAt + 1 } };
  store.write('ana', state);
  s.advance(30 * DAY + 1);
  assert.equal((await reopened.readActivity('ana')).length, 1);
  assert.equal((await call('PUT /api/buddy/feedback', 'ana', { requestId: secondId, rating: 'useful' })).status, 404);
  assert.equal(Object.hasOwn((await s.status()).history[0], 'feedback'), false);
});

test('clearing history or deleting the account while the provider runs removes all meter data', async t => {
  for (const removeAccount of [false, true]) await t.test(removeAccount ? 'delete account' : 'clear history', async t => {
    let callbacks, complete, appointed;
    const started = new Promise(resolve => { appointed = resolve; });
    const s = setup(t, { answer: (_input, args) => {
      callbacks = args;
      appointed();
      return new Promise(resolve => { complete = resolve; });
    } });
    await s.provision();
    await s.consent();
    const response = s.chat();
    await started;
    callbacks.onDispatch();
    assert.equal((await s.api.readActivity('ana'))[0].provider.dispatchedAt, s.now());
    if (removeAccount) {
      s.users.delete('ana');
      s.api.removeUser('ana');
    } else {
      callbacks.onUsage(providerUsage);
      assert.equal((await s.call('DELETE /api/buddy/history')).status, 200);
    }
    callbacks.onUsage(providerUsage);
    complete(answer);
    assert.equal((await response).body.code, 'cancelled');
    assert.deepEqual(await s.api.readActivity('ana'), []);
    if (removeAccount) assert.deepEqual(fs.readdirSync(s.dir), []);
    else assert.equal((await s.status()).credits, balance);
  });
});

test('a continuation of a pre-meter session has no cost cohort until a new session begins', async t => {
  const s = setup(t);
  await s.provision();
  await s.consent();
  assert.equal((await s.chat()).status, 200);
  const store = createBuddyStore({ dir: s.dir, secret: 'test-secret-for-encryption', now: s.now });
  const legacy = store.readPersisted('ana');
  delete legacy.activity[0].conversationId;
  delete legacy.activity[0].providerSettledAt;
  store.write('ana', legacy);
  s.advance(1);
  assert.equal((await s.chat()).status, 200);
  let entries = await s.api.readActivity('ana');
  assert.equal(Object.hasOwn(entries[0], 'providerSettledAt'), false);
  assert.equal(entries[1].conversationStarted, false);
  assert.equal(Object.hasOwn(entries[1], 'conversationId'), false);
  s.advance(30 * 60_000);
  const next = await s.chat();
  assert.equal(next.status, 200);
  entries = await s.api.readActivity('ana');
  assert.equal(entries[2].conversationId, next.body.message.requestId);
});

test('a user can change or remove feedback for their tracked answer without funding, consent or another provider call', async t => {
  const s = setup(t);
  await s.provision();
  await s.consent();
  const requestId = s.id();
  assert.equal((await s.chat({ requestId })).body.message.feedback, null);
  assert.equal((await s.status()).history[0].feedback, null);
  const submit = (rating, uid = 'ana', extra = {}, call = s.call) =>
    call('PUT /api/buddy/feedback', uid, { requestId, rating, ...extra });

  assert.equal((await submit('useful', 'unknown')).status, 401);
  assert.equal((await submit('useful', 'caio')).status, 404);
  assert.equal((await submit('useful', 'ana', { userId: 'caio' })).status, 400);
  assert.equal((await submit('useful', 'ana', { requestId: 'invalid' })).status, 400);
  assert.equal((await submit('good')).status, 400);
  const switchedSession = s.on(s.make({ readBody: async req => { req.userId = 'caio'; return req.body; } }));
  assert.equal((await submit('useful', 'ana', {}, switchedSession)).status, 401);

  for (const rating of ['useful', 'useful', 'not-useful']) {
    assert.deepEqual((await submit(rating)).body, { requestId, rating });
  }
  const replay = await s.chat({ requestId });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.message.feedback, 'not-useful');
  assert.equal((await s.status()).history[0].feedback, 'not-useful');
  assert.equal((await s.api.readActivity('ana'))[0].rating, 'not-useful');
  assert.equal((await s.status()).spentCredits, 1);
  await s.provision({ plan: 'none', credits: 0 });
  await s.consent({ accepted: false });
  const noFunding = s.on(s.make({ memberCycle: () => assert.fail('feedback must not consult funding'),
    paidIndividualCycle: () => assert.fail('feedback must not consult funding') }));
  assert.deepEqual((await submit(null, 'ana', {}, noFunding)).body, { requestId, rating: null });
  assert.equal((await s.status()).history[0].feedback, null);
  assert.equal(Object.hasOwn((await s.api.readActivity('ana'))[0], 'rating'), false);
  assert.equal(s.calls.length, 1);
});

test('legacy history stays readable, expired metadata is hidden and pruned on write, and clear starts a new cohort', async t => {
  const s = setup(t);
  await s.provision();
  await s.consent();
  const store = createBuddyStore({ dir: s.dir, secret: 'test-secret-for-encryption', now: s.now });
  const old = await s.chat();
  const legacy = store.readPersisted('ana');
  delete legacy.activity;
  store.write('ana', legacy);
  assert.deepEqual(await s.api.readActivity('ana'), []);
  assert.equal(Object.hasOwn((await s.status()).history[0], 'feedback'), false);
  const rate = requestId => s.call('PUT /api/buddy/feedback', 'ana', { requestId, rating: 'useful' });
  assert.equal((await rate(old.body.message.requestId)).status, 404);

  s.advance(100);
  const tracked = await s.chat();
  assert.equal((await rate(tracked.body.message.requestId)).status, 200);
  s.advance(30 * DAY);
  assert.equal((await s.api.readActivity('ana')).length, 1, 'the lower boundary is inclusive');
  s.advance(1);
  const [file] = fs.readdirSync(s.dir).map(name => path.join(s.dir, name));
  const bytes = fs.readFileSync(file);
  assert.deepEqual(await s.api.readActivity('ana'), []);
  assert.deepEqual(fs.readFileSync(file), bytes, 'reading metrics never prunes or writes');
  assert.equal((await rate(tracked.body.message.requestId)).status, 404);
  await s.consent();
  assert.equal(Object.hasOwn(store.readPersisted('ana'), 'activity'), false);
  assert.equal(Object.hasOwn((await s.status()).history[1], 'feedback'), false);

  const current = await s.chat();
  assert.equal((await rate(current.body.message.requestId)).status, 200);
  assert.equal((await s.call('DELETE /api/buddy/history')).status, 200);
  assert.deepEqual(await s.api.readActivity('ana'), []);
  assert.equal((await rate(current.body.message.requestId)).status, 404);
  await s.provision();
  assert.equal((await s.chat()).status, 200);
  assert.equal((await s.api.readActivity('ana'))[0].conversationStarted, true);
});

test('progress analysis requires its own disclosure and validates the selection before booking a credit', async t => {
  const s = setup(t, { routes: { readTrainingState: uid => uid === 'ana' ? { workouts: analysisWorkouts } : null } });
  await s.provision({ credits: 1 });
  const account = await s.status();
  assert.equal(account.price, 1);
  const disclosure = account.progressAnalysis.disclosure;
  assert.equal(disclosure.version, 1);
  assert.match(disclosure.text, /só para esta análise/);
  assert.equal((await askProgress(s)).body.code, 'consent-required');
  await s.consent();
  await s.call('POST /api/buddy/personalization', 'ana', { accepted: true, version: 1 });
  assert.equal((await askProgress(s, { ...analysisWeek, accepted: false })).body.code, 'progress-report-consent-required');
  const outdated = await askProgress(s, { ...analysisWeek, version: 2 });
  assert.equal(outdated.body.code, 'progress-report-consent-changed');
  assert.deepEqual(outdated.body.disclosure, disclosure);
  for (const bad of [
    null, { ...analysisWeek, period: 'year' }, { ...analysisWeek, start: '2025-06-99' },
    { ...analysisWeek, timeZone: 'Bad/Zone' }, { ...analysisWeek, activeDays: 9 }, { ...analysisWeek, userId: 'caio' },
  ]) assert.equal((await askProgress(s, bad)).body.code, 'invalid-progress-report');
  assert.equal((await askProgress(s, { ...analysisWeek, start: '2025-06-12' })).body.code, 'progress-report-unavailable');
  assert.equal((await askProgress(s, { ...analysisWeek, start: '2025-06-16' })).body.code, 'progress-report-unavailable');
  assert.equal((await s.status()).credits, 1);
  assert.deepEqual(s.calls, []);
});

test('selected progress is private, calculated from the signed-in profile and excluded from future model history', async t => {
  const reads = [];
  const s = setup(t, { routes: { readTrainingState: uid => {
    reads.push(uid);
    return { userId: uid, workouts: analysisWorkouts, health: 'perfil privado' };
  } }, answer: input => input.progressReport ? { ...answer, answer: 'Orientação privada da análise.' } : answer });
  await s.provision();
  await s.consent();
  await s.chat({ question: 'Texto privado de um chat anterior.' });
  await s.call('POST /api/buddy/personalization', 'ana', { accepted: true, version: 1 });

  const response = await askProgress(s);
  assert.equal(response.status, 200);
  assert.equal(response.body.credits, 1);
  assert.deepEqual(response.body.message.progressReport, analysisFacts);
  assert.equal(response.body.message.usedTrainingProgress, undefined);
  assert.deepEqual(s.calls[1], { question: response.body.message.question, conversation: [], progressReport: analysisFacts });
  assert.deepEqual(reads, ['ana']);
  assert.deepEqual((await s.status('caio')).history, []);

  await s.chat({ question: 'Podemos falar de caminhada?' });
  assert.ok(s.calls[2].conversation.some(({ text }) => text === 'Texto privado de um chat anterior.'));
  assert.ok(s.calls[2].conversation.every(({ text }) => text !== 'Orientação privada da análise.'));
  assert.deepEqual((await s.status()).history[1].progressReport, analysisFacts);
});

test('plan restrictions hide the report disclosure and reject new analyses while allowing chat and paid replay', async t => {
  let allowed = true;
  const reads = [];
  const s = setup(t, { routes: {
    progressAnalysisAllowed: uid => uid === 'ana' && allowed,
    readTrainingState: uid => { reads.push(uid); return { workouts: analysisWorkouts }; },
  } });
  await s.provision();
  await s.consent();
  const requestId = s.id();
  const first = await askProgress(s, analysisWeek, requestId);
  assert.equal(first.status, 200);

  allowed = false;
  const account = await s.status();
  assert.equal(account.progressAnalysis, undefined);
  assert.equal(account.personalization.enabled, false);
  const blocked = await askProgress(s);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'progress-report-plan-required');
  assert.equal((await s.status()).credits, 2);
  assert.deepEqual((await askProgress(s, analysisWeek, requestId)).body, { ...first.body, replayed: true });
  assert.equal((await s.chat()).status, 200);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(reads, ['ana']);
});

test('progress replay is priced once across restart even after editing profile and conflicts on changed scope', async t => {
  let workouts = analysisWorkouts;
  const readTrainingState = () => ({ workouts });
  const s = setup(t, { routes: { readTrainingState } });
  await s.provision();
  await s.consent();
  const requestId = s.id();
  const first = await askProgress(s, analysisWeek, requestId);
  assert.equal(first.status, 200);
  workouts = [];
  const restarted = s.on(s.make({ readTrainingState }));
  const replay = await restarted('POST /api/buddy/chat', 'ana', { requestId, progressReport: analysisWeek });
  assert.deepEqual(replay.body, { ...first.body, replayed: true });
  for (const change of [{ period: 'month', start: '2025-06-01' }, { version: 2 }, { timeZone: 'America/Sao_Paulo' }]) {
    const conflict = await restarted('POST /api/buddy/chat', 'ana', { requestId, progressReport: { ...analysisWeek, ...change } });
    assert.equal(conflict.body.code, 'request-conflict');
  }
  const plain = await restarted('POST /api/buddy/chat', 'ana', { requestId, question: first.body.message.question });
  assert.equal(plain.body.code, 'request-conflict');
  const { period, start, timeZone, version } = analysisWeek;
  const serialized = JSON.stringify({ period, start, timeZone, version });
  assert.equal((await restarted('POST /api/buddy/chat', 'ana', { requestId, question: serialized })).body.code, 'request-conflict');
  assert.equal((await askProgress(s, analysisWeek, requestId, 'caio')).body.code, 'plan-required');
  assert.equal((await s.status()).spentCredits, 1);
  assert.equal(s.calls.length, 1);
});

test('a plan change during analysis releases the credit without saving the answer', async t => {
  let allowed = true;
  let started;
  let finishAnswer;
  const providerStarted = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { finishAnswer = resolve; });
  const s = setup(t, {
    routes: { progressAnalysisAllowed: () => allowed, readTrainingState: () => ({ workouts: analysisWorkouts }) },
    answer: () => { started(); return response; },
  });
  await s.provision({ credits: 1 });
  await s.consent();
  const pending = askProgress(s);
  await providerStarted;
  allowed = false;
  finishAnswer(answer);
  assert.equal((await pending).body.code, 'cancelled');
  const account = await s.status();
  assert.equal(account.credits, 1);
  assert.equal(account.spentCredits, 0);
  assert.deepEqual(account.history, []);
});

test('provider error or revoking chat consent while a report is in flight makes its credit available again', async t => {
  let announce;
  let release;
  const started = new Promise(resolve => { announce = resolve; });
  const s = setup(t, {
    routes: { readTrainingState: () => ({ workouts: analysisWorkouts }) },
    answer(input, { signal }) {
      if (release) announce(signal);
      return release || { ok: false, code: 'provider-error' };
    },
  });
  await s.provision({ credits: 1 });
  await s.consent();
  const failedId = s.id();
  assert.equal((await askProgress(s, analysisWeek, failedId)).body.code, 'provider-error');
  assert.equal((await askProgress(s, analysisWeek, failedId)).body.code, 'provider-error');
  assert.equal((await s.status()).credits, 1);
  assert.equal(s.calls.length, 1);

  let done;
  release = new Promise(resolve => { done = resolve; });
  const requestId = s.id();
  const pending = askProgress(s, analysisWeek, requestId);
  const signal = await started;
  assert.equal((await s.status()).credits, 0);
  assert.equal((await askProgress(s, analysisWeek, requestId)).body.code, 'pending');
  await s.call('POST /api/buddy/personalization', 'ana', { accepted: false });
  assert.equal(signal.aborted, false);
  const revoked = await s.consent({ accepted: false });
  assert.equal(revoked.body.consent, false);
  assert.equal(signal.aborted, true);
  done(answer);
  assert.equal((await pending).body.code, 'cancelled');
  assert.equal((await s.status()).credits, 1);
  assert.equal((await s.status()).spentCredits, 0);
  assert.deepEqual((await s.status()).history, []);
  assert.equal(s.calls.length, 2);
});

test('retains server-owned context and lets a user erase it without another debit', async t => {
  const s = setup(t);
  await s.provision();
  await s.consent();
  const first = await s.chat({ conversation: [{ role: 'user', text: 'suposto histórico' }] });
  assert.deepEqual(s.calls[0].conversation, []);
  const exclusive = await s.chat({ question: 'E no fim de semana?' });
  assert.equal(exclusive.status, 200);
  assert.deepEqual(s.calls[1].conversation, [{ role: 'user', text: question }, { role: 'assistant', text: answer.answer }]);
  assert.equal((await s.call('DELETE /api/buddy/history')).status, 200);
  assert.equal((await s.chat({ requestId: first.body.message.requestId })).body.code, 'history-cleared');
  assert.deepEqual((await s.status()).history, []);
  assert.equal((await s.status()).spentCredits, 2);
  assert.equal((await s.status()).credits, 1);
  assert.equal(s.calls.length, 2);
  const { activity, creditRows } = await s.api.readMetricsEvidence('ana');
  assert.deepEqual(activity, []);
  assert.deepEqual(creditRows, [{ wallet: 'manual', status: 'matched' }, { wallet: 'manual', status: 'matched' }]);
});

test('consent revocation cancels in-flight replies even if the provider ignores abort', async t => {
  let provide;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const s = setup(t, {
    routes: { readTrainingState: () => ({ workouts: [], scheduleMode: 'rotation', weekTarget: 3 }) },
    answer: (input, args) => { signalStarted(args.signal); return new Promise(resolve => { provide = resolve; }); }
  });
  await s.provision();
  await s.consent();
  const permission = (accepted = true) => s.call('POST /api/buddy/personalization', 'ana', { accepted, version: 1 });
  assert.equal((await permission()).body.personalization.enabled, true);
  const pending = s.chat();
  const signal = await started;
  assert.deepEqual(s.calls[0].trainingProgress, { sessionsThisWeek: 0, weeklyGoal: 3 });
  const revoked = (await s.consent({ accepted: false })).body;
  assert.equal(revoked.consent, false);
  assert.equal(revoked.personalization.enabled, false);
  assert.equal(signal.aborted, true);
  assert.equal((await pending).body.code, 'cancelled');
  provide(answer);
  assert.equal((await s.status()).credits, balance);
  assert.deepEqual((await s.status()).history, []);
  assert.equal((await s.chat()).body.code, 'consent-required');
  assert.equal((await permission()).body.code, 'consent-required');
  assert.equal((await s.consent()).body.personalization.enabled, false);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [{ wallet: 'manual', status: 'matched' }]);
});

test('progress consent is off for existing chats, requires its own version and stays scoped to each account', async t => {
  const reads = [];
  const profiles = {
    ana: {
      firstName: 'Nome privado', weekStart: 1, scheduleMode: 'rotation', weekTarget: 4, weight: 70, reminder: { tz: 'America/Belem' },
      workouts: [null, { d: '2025-06-08' }, { d: '2025-06-11', notes: 'Nota privada' },
        { d: '2025-06-15', name: 'Rotina privada', images: ['foto-privada.png'] },
        { d: '2025-06-16' }, { d: '2025-06-15-extra' }, { d: '2025-06-15', duration: 3600 }]
    },
    caio: { workouts: [], weekTarget: 5 }
  };
  const readTrainingState = uid => { reads.push(uid); return profiles[uid]; };
  const s = setup(t, { routes: { readTrainingState } });
  s.advance(Date.parse('2025-06-16T01:30:00Z') - s.now());
  const enable = (userId, data = {}) => s.call('POST /api/buddy/personalization', userId, { accepted: true, version: 1, ...data });
  const old = s.on(s.make());
  assert.equal((await old('POST /api/buddy/consent', 'ana', { accepted: true, version: 1 })).body.personalization, undefined);
  assert.equal((await s.status()).personalization.enabled, false);
  assert.equal((await enable('nobody')).body.code, 'not-signed-in');
  assert.equal((await enable('caio')).body.code, 'consent-required');
  assert.equal((await enable('ana')).body.code, 'plan-required');
  await s.provision();
  await s.provision({ userId: 'caio' });
  await s.consent({}, 'caio');

  const fake = { trainingProgress: { sessionsThisWeek: 67 }, userId: 'caio' };
  assert.equal((await s.chat(fake)).body.message.usedTrainingProgress, undefined);
  assert.equal(s.calls[0].trainingProgress, undefined);
  assert.deepEqual(reads, []);
  const stale = await enable('ana', { version: 0 });
  assert.equal(stale.body.code, 'personalization-changed');
  assert.equal(stale.body.disclosure.version, 1);
  assert.equal((await enable('ana', { accepted: 'true' })).body.code, 'invalid-personalization');
  assert.equal((await enable('ana', { userId: 'caio' })).body.personalization.enabled, true);
  assert.equal((await s.status('caio')).personalization.enabled, false);
  assert.deepEqual(reads, []);
  const afterRestart = s.on(s.make({ readTrainingState }));
  assert.equal((await afterRestart('GET /api/buddy', 'ana')).body.personalization.enabled, true);
  const requestId = s.id();
  const personalized = await s.chat({ requestId, ...fake });
  assert.equal(personalized.status, 200);
  assert.equal(personalized.body.message.usedTrainingProgress, true);
  assert.deepEqual(reads, ['ana']);
  assert.deepEqual(s.calls[1].trainingProgress, { sessionsThisWeek: 3, weeklyGoal: 4 });
  assert.equal((await s.chat({}, 'caio')).body.message.usedTrainingProgress, undefined);
  const revoked = (await enable('ana', { accepted: false })).body;
  assert.equal(revoked.personalization.enabled, false);
  assert.equal(revoked.consent, true);
  assert.equal(revoked.history[1].usedTrainingProgress, true);
  assert.equal(revoked.history[1].trainingProgress, undefined);
  assert.equal((await s.chat({ requestId })).body.replayed, true);
  assert.equal((await s.chat({ question: 'E agora?' })).body.message.usedTrainingProgress, undefined);
  assert.deepEqual(s.calls[3].conversation, [{ role: 'user', text: question }, { role: 'assistant', text: answer.answer }]);
  assert.equal(s.calls[3].trainingProgress, undefined);
  assert.deepEqual(reads, ['ana']);
});

test('the authorized chat sends the active rotation target to the adapter and drops an earlier goal on plan changes', async t => {
  const sent = [];
  const profile = {
    workouts: [{ d: '2025-06-15', note: 'Treino privado' }], routines: [{ id: 'push' }], rotation: { id: 'loop' },
    weekTarget: '3.6', scheduleMode: 'week', queue: { ids: ['push'], since: 0, startsOn: '2025-06-14', rotationId: 'loop' },
  };
  const s = setup(t, {
    routes: { readTrainingState: () => profile },
    answer: input => answerBuddy(input, { adapter: { async invoke({ prompt, system }) {
      sent.push(JSON.parse(prompt).trainingProgress);
      assert.doesNotMatch(prompt, /Treino privado/);
      assert.match(system, /meta semanal de treinos que constar no resumo atual/);
      return { code: 0, text: '{"answer":"Confira seu próximo treino.","sourceIds":[]}' };
    } } }),
  });
  s.advance(Date.parse('2025-06-15T12:00:00Z') - s.now());
  await s.provision();
  await s.consent();
  const consent = await s.call('POST /api/buddy/personalization', 'ana', { accepted: true, version: 1 });
  assert.equal(consent.body.personalization.enabled, true);
  assert.match(consent.body.personalization.disclosure.text, /meta numérica da sua rotação ativa/);
  assert.equal((await s.chat()).status, 200);

  profile.queue = { ...profile.queue, rotationId: 'coach' };
  profile.scheduleMode = 'rotation';
  assert.equal((await s.chat()).status, 200);

  profile.queue = null;
  profile.scheduleMode = 'week';
  assert.equal((await s.chat()).status, 200);
  assert.deepEqual(sent, [{ sessionsThisWeek: 1, weeklyGoal: 4 }, { sessionsThisWeek: 1 }, { sessionsThisWeek: 1 }]);
  assert.equal((await s.status()).spentCredits, 3);
});

test('progress revocation cancels its pending generation, and an absent profile sends an ordinary turn', async t => {
  let markStarted;
  let provide;
  let profile = { workouts: [], weekTarget: 2 };
  const s = setup(t, {
    routes: { readTrainingState: () => profile },
    answer: (input, { signal }) => {
      markStarted(signal);
      return new Promise(resolve => { provide = resolve; });
    }
  });
  const permission = accepted => s.call('POST /api/buddy/personalization', 'ana', { accepted, version: 1 });
  await s.provision();
  await s.consent();
  await permission(true);
  const started = new Promise(resolve => { markStarted = resolve; });
  const firstId = s.id();
  const pending = s.chat({ requestId: firstId });
  const signal = await started;
  const revoked = (await permission(false)).body;
  assert.equal(revoked.consent, true);
  assert.equal(revoked.personalization.enabled, false);
  assert.equal(signal.aborted, true);
  // Re-granting immediately cannot recover a previously cancelled response.
  await permission(true);
  assert.equal((await pending).body.code, 'cancelled');
  provide(answer);
  assert.equal((await s.chat({ requestId: firstId })).body.code, 'cancelled');
  assert.equal((await s.status()).credits, balance);
  assert.deepEqual((await s.status()).history, []);

  profile = null;
  const plainStarted = new Promise(resolve => { markStarted = resolve; });
  const ordinary = s.chat();
  const plainSignal = await plainStarted;
  assert.equal(s.calls[1].trainingProgress, undefined);
  await permission(false);
  assert.equal(plainSignal.aborted, false);
  provide(answer);
  assert.equal((await ordinary).body.message.usedTrainingProgress, undefined);
  assert.equal((await s.status()).credits, balance - 1);
});

test('the last sponsored credit can be reserved by only one student and never grants access to their chat', async t => {
  let provide;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const cycle = { ownerId: 'admin', startsAt: 1, expiresAt: 9e12, buddyCredits: 1 };
  const s = setup(t, {
    answer: () => { signalStarted(); return new Promise(resolve => { provide = resolve; }); },
    routes: {
      memberCycle: uid => ['ana', 'caio'].includes(uid) ? cycle : null,
      ownerCycle: uid => uid === cycle.ownerId ? cycle : null
    }
  });
  await s.consent();
  await s.consent({}, 'caio');
  const ana = await s.status();
  const caio = await s.status('caio');
  assert.equal(ana.funding, 'trainer');
  assert.notEqual(ana.fundingKey, caio.fundingKey);
  assert.equal((await s.chat({ funding: 'individual' })).body.code, 'funding-changed');
  assert.equal((await s.chat({ fundingKey: ana.fundingKey }, 'caio')).body.code, 'funding-changed');
  const requestId = s.id();
  const pending = s.chat({ requestId, funding: 'trainer', fundingKey: ana.fundingKey });
  await started;
  assert.equal((await s.chat({ fundingKey: caio.fundingKey }, 'caio')).body.code, 'insufficient-credits');
  assert.deepEqual((await s.call('GET /api/buddy/personal-credits', 'caio')).body, { credits: null });
  assert.deepEqual((await s.call('GET /api/buddy/personal-credits', 'admin')).body.credits,
    { available: 0, limit: 1, used: 0, expiresAt: cycle.expiresAt });
  provide(answer);
  assert.equal((await pending).status, 200);
  assert.equal((await s.chat({ requestId })).body.replayed, true);
  assert.equal(s.calls.length, 1);
  assert.deepEqual((await s.status('admin')).history, []);
  assert.deepEqual((await s.status('caio')).history, []);
  assert.equal((await s.call('GET /api/buddy/personal-credits', 'admin')).body.credits.used, 1);
});

test('the trainer allocates only to active students and can redistribute around existing usages and holds', async t => {
  const cycle = { ownerId: 'admin', startsAt: 1, expiresAt: 9e12, buddyCredits: 4 };
  const links = new Map([['ana', 'ana-first'], ['caio', 'caio-first']]);
  let block = false;
  let provide;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const routes = {
    ownerCycle: uid => uid === 'admin' ? cycle : null,
    memberCycle: uid => uid === 'admin' ? cycle : links.has(uid) ? { ...cycle, grantId: links.get(uid) } : null,
    personalMembers: owner => owner === 'admin' ? [...links].map(([uid, grantId]) => ({ uid, grantId })) : []
  };
  const s = setup(t, { routes, answer: () => {
    if (!block) return answer;
    markStarted();
    return new Promise(resolve => { provide = resolve; });
  } });
  const path = '/api/buddy/personal-credits/allocations';
  const get = (uid = 'admin') => s.call('GET ' + path, uid);
  const save = (revision, inputs, user = 'admin') => s.call('PUT ' + path, user, { revision,
    allocations: inputs.map(([userId, limit]) => ({ userId, limit })) });
  const send = async (uid = 'ana', data) => s.chat({ fundingKey: (await s.status(uid)).fundingKey, ...data }, uid);
  await s.consent();
  await s.consent({}, 'admin');
  assert.equal((await get('unknown')).status, 401);
  assert.equal((await get('ana')).body.code, 'personal-cycle-required');
  assert.equal((await send()).status, 200);
  const legacy = (await get()).body;
  assert.deepEqual(legacy.students.map(({ userId, used, limit }) => [userId, used, limit]), [['ana', 1, null], ['caio', 0, null]]);
  assert.equal((await save(legacy.revision, [['caio', 1]], 'ana')).body.code, 'personal-cycle-required');
  assert.equal((await save(legacy.revision, [['admin', 1]])).body.code, 'invalid-allocations');
  assert.equal((await save(legacy.revision, [['ana', 2], ['ana', 2]])).body.code, 'invalid-allocations');

  const saved = (await save(legacy.revision, [['ana', 2], ['caio', 2]])).body;
  assert.equal(saved.managed, true);
  assert.equal(saved.ownerAvailable, 0);
  assert.equal((await s.status()).credits, 1);
  assert.equal((await send('admin')).body.code, 'insufficient-credits');
  assert.equal((await s.status('caio')).credits, 2);
  block = true;
  const pending = send();
  await started;
  const held = (await get()).body;
  assert.equal(held.students[0].pending, 1);
  assert.equal((await save(saved.revision, [['ana', 1], ['caio', 2]])).body.code, 'allocations-changed');
  assert.equal((await save(held.revision, [['ana', 1], ['caio', 2]])).body.code, 'allocation-below-use');
  assert.equal((await save(held.revision, [['ana', 2], ['caio', 3]])).body.code, 'allocation-over-budget');

  links.set('ana', 'ana-reconnected');
  assert.equal((await save(held.revision, [['ana', 2], ['caio', 1]])).body.code, 'allocations-changed');
  provide(answer);
  assert.equal((await pending).body.code, 'cancelled');
  assert.equal((await s.status()).credits, 0);
  const fresh = (await get()).body;
  assert.equal(fresh.used, 1);
  assert.equal(fresh.ownerAvailable, 1);
  assert.equal((await save(fresh.revision, [['ana', 2], ['caio', 1]])).body.ownerAvailable, 1);
  const reopened = s.on(s.make(routes));
  const restored = (await reopened('GET ' + path, 'admin')).body;
  assert.equal(restored.managed, true);
  assert.equal(restored.students[0].available, 1);
  assert.equal(restored.students[1].available, 1);
  assert.equal(restored.history, undefined);
});

test('friends groups have an isolated shared pool and only the owner can manage already enrolled members', async t => {
  let block = true;
  let provide;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const personal = { ownerId: 'admin', startsAt: 1, expiresAt: 9e12, buddyCredits: 7 };
  const s = setup(t, { routes: { memberCycle: uid => uid === 'ana' ? personal : null }, answer: () => {
    if (!block) return answer;
    markStarted();
    return new Promise(resolve => { provide = resolve; });
  } });
  s.users.set('dora', { id: 'dora', name: 'Dora' });
  const adminGroup = '/api/admin/buddy/friends';
  const ownGroup = '/api/buddy/friends';
  const get = (uid = 'ana', viewer = 'admin') => s.call('GET ' + adminGroup, viewer, undefined, adminGroup + '?ownerId=' + uid);
  const update = (detail = {}, viewer = 'admin') => s.call('PUT ' + adminGroup, viewer, { ownerId: 'ana', action: 'start', revision: null,
    limit: 2, expiresAt: s.now() + DAY, memberIds: ['ana', 'caio'], ...detail });
  const groupKey = uid => s.status(uid).then(result => result.fundingOptions.find(option => option.source === 'group')?.fundingKey);
  const remove = (ownerId, memberId, revision) => s.call('DELETE ' + ownGroup + '/members', ownerId, { memberId, revision });
  assert.equal((await update({}, 'ana')).status, 403);
  assert.equal((await get('ana', 'caio')).status, 403);
  assert.equal((await update({ memberIds: ['ghost'] })).body.code, 'invalid-group');
  assert.equal((await update({ memberIds: ['caio', 'caio'] })).body.code, 'invalid-group');
  const created = (await update()).body.group;
  assert.equal(created.available, 2);
  assert.equal((await update()).body.code, 'group-changed');
  assert.equal((await update({ ownerId: 'dora' })).body.code, 'group-member-assigned');
  await s.provision();
  await s.consent();
  await s.consent({}, 'caio');
  const viewer = (await s.call('GET ' + ownGroup)).body.group;
  assert.deepEqual(viewer.members.map(member => member.userId), ['ana', 'caio']);
  assert.equal(viewer.history, undefined);
  assert.deepEqual((await s.call('GET ' + ownGroup, 'caio')).body, { group: null });
  assert.equal((await s.status('dora')).access, false);
  assert.equal((await s.status('caio')).friendGroupOwner, undefined);
  assert.deepEqual((await s.status()).fundingOptions.map(option => [option.source, option.credits]),
    [['individual', 3], ['trainer', 7], ['group', 2]]);
  const caioKey = await groupKey('caio');
  assert.equal((await s.chat({ funding: 'group', fundingKey: caioKey })).body.code, 'funding-changed');
  const victim = s.chat({ funding: 'group', fundingKey: caioKey }, 'caio');
  await started;
  assert.equal((await update({ action: 'update', revision: created.revision, limit: 0 })).body.code, 'group-below-use');
  assert.equal((await remove('caio', 'ana', created.revision)).body.code, 'group-not-found');
  const removed = (await remove('ana', 'caio', created.revision)).body.group;
  assert.deepEqual(removed.members.map(member => member.userId), ['ana']);
  assert.equal((await update({ action: 'update', revision: created.revision })).body.code, 'group-changed');
  assert.equal((await update({ action: 'update', revision: removed.revision })).status, 200);
  assert.notEqual(await groupKey('caio'), caioKey);
  assert.equal((await s.call('POST ' + ownGroup + '/leave', 'caio', { fundingKey: caioKey })).body.code, 'funding-changed');
  provide(answer);
  assert.equal((await victim).body.code, 'cancelled');
  assert.equal((await get()).body.group.available, 2);

  block = false;
  const id = s.id();
  assert.equal((await s.chat({ requestId: id, funding: 'group', fundingKey: await groupKey('ana') })).body.credits, 1);
  assert.equal((await s.status()).credits, 3);
  assert.equal((await s.chat({ requestId: id, funding: 'individual' })).body.replayed, true);
  assert.equal((await get()).body.group.used, 1);
  assert.equal((await s.status('caio')).history.length, 0);
  for (const uid of ['ana', 'caio']) {
    assert.deepEqual((await s.api.readMetricsEvidence(uid)).creditRows, [{ wallet: 'friends', status: 'matched' }]);
  }
  const leave = { fundingKey: await groupKey('ana') };
  assert.equal((await s.call('POST ' + ownGroup + '/leave', 'ana', leave)).body.friendGroupOwner, true);
  assert.equal((await s.call('POST ' + ownGroup + '/leave', 'ana', leave)).status, 200);
  assert.equal(await groupKey('ana'), undefined);
  assert.equal((await s.status()).history.length, 1);
  assert.equal((await get()).body.group.used, 1);
  const reopened = s.on(s.make());
  assert.equal((await reopened('GET /api/buddy', 'caio')).body.credits, 1);
  const current = (await get()).body.group;
  assert.equal((await update({ action: 'close', revision: current.revision })).body.group.status, 'closed');
  assert.equal(await groupKey('caio'), undefined);
  const retired = (await get()).body.group;
  assert.equal(retired.used, 1);
  const newGroup = (await update({ revision: retired.revision })).body.group;
  assert.equal(newGroup.used, 0);
  s.users.delete('ana');
  assert.equal(await groupKey('caio'), undefined);
  s.api.removeUser('ana');
  assert.equal(await groupKey('caio'), undefined);
});

test('an unavailable group entitlement does not block an independent balance', async t => {
  const s = setup(t, { routes: { topupSourcesOffered: () => {
    throw new Error('simulated purchase catalog outage');
  } } });
  await s.provision();
  await s.consent();
  fs.writeFileSync(path.join(s.dir, 'friends.enc'), 'not an entitlement', { mode: 0o600 });
  assert.deepEqual((await s.status()).fundingOptions.map(option => option.source), ['individual']);
  assert.equal((await s.status()).topupSources, undefined);
  assert.equal((await s.chat({ funding: 'group' })).body.code, 'storage-error');
  assert.equal((await s.chat()).body.credits, balance - 1);
  assert.equal((await s.status('caio')).code, 'storage-error');
});

test('a buyer can find a payment under review without an active Buddy plan or checkout destination', async t => {
  const s = setup(t, { routes: { enabled: false, topupSourcesOffered: () => [], topupReviewPending: (req, uid) => uid === 'ana' } });
  const buyer = await s.status();
  assert.equal(buyer.access, false);
  assert.equal(buyer.topupSources, undefined);
  assert.equal(buyer.topupReviewPending, true);
  assert.equal((await s.status('caio')).topupReviewPending, undefined);
});

test('a revoked sponsor or a failed reply releases its hold and renewal never borrows from the old cycle', async t => {
  let cycle = { ownerId: 'admin', startsAt: 1, expiresAt: 9e12, buddyCredits: 2 };
  let connected = true;
  let rise;
  const s = setup(t, {
    answer: () => new Promise(resolve => { rise = resolve; }),
    routes: { memberCycle: () => connected ? cycle : null, ownerCycle: () => cycle }
  });
  await s.consent();
  const { fundingKey } = await s.status();
  const balance = async () => (await s.call('GET /api/buddy/personal-credits', 'admin')).body.credits;
  const blocked = s.chat({ funding: 'trainer', fundingKey });
  await Promise.resolve();
  assert.equal((await balance()).available, 1);
  connected = false;
  rise(answer);
  assert.equal((await blocked).body.code, 'cancelled');
  assert.deepEqual((await s.status()).history, []);
  assert.equal((await balance()).available, 2);

  connected = true;
  const failed = s.chat({ fundingKey });
  await Promise.resolve();
  rise({ code: 'timeout' });
  assert.equal((await failed).status, 504);
  assert.equal((await balance()).used, 0);
  const ok = s.chat({ fundingKey });
  await Promise.resolve();
  rise(answer);
  assert.equal((await ok).status, 200);
  assert.equal((await balance()).used, 1);
  const first = cycle;
  cycle = { ...cycle, startsAt: 2 };
  assert.equal((await balance()).available, 2);
  assert.equal((await s.chat({ fundingKey })).body.code, 'funding-changed');
  cycle = first; // The same paid cycle can be reinstated after reconciliation.
  assert.equal((await balance()).available, 1);
});

test('a committed sponsored reply is charged once after a ledger write fails and the API restarts', async t => {
  const cycle = { ownerId: 'admin', startsAt: 5, expiresAt: 9e12, buddyCredits: 1 };
  const routes = { memberCycle: () => cycle, ownerCycle: () => cycle };
  let provide;
  const s = setup(t, { routes, answer: () => new Promise(resolve => { provide = resolve; }) });
  await s.consent();
  const { fundingKey } = await s.status();
  const requestId = s.id();
  const pending = s.chat({ requestId, fundingKey });
  await Promise.resolve();
  const originalRename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (source, dest) => {
    if (dest.includes(path.sep + 'personal' + path.sep)) throw Object.assign(new Error('simulated interruption'), { code: 'EIO' });
    return originalRename(source, dest);
  });
  provide(answer);
  assert.equal((await pending).status, 503);
  failure.mock.restore();
  const reopened = s.make(routes);
  const persisted = () => fs.readdirSync(s.dir, { recursive: true }).filter(file => file.endsWith('.enc')).sort()
    .map(file => fs.readFileSync(path.join(s.dir, file)));
  const before = persisted();
  const live = await reopened.readMetricsEvidence('ana');
  const pendingAt = s.now();
  assert.deepEqual(live.creditRows, [{ wallet: 'trainer', status: 'pending' }]);
  assert.equal(live.creditPartial, false);
  s.advance(31_000);
  assert.deepEqual((await reopened.readMetricsEvidence('ana')).creditRows, live.creditRows);
  assert.deepEqual(persisted(), before, 'evidence reads must not reconcile an expired reservation');
  const restart = s.on(reopened);
  const balance = await restart('GET /api/buddy/personal-credits', 'admin');
  assert.equal(balance.body.credits.used, 1);
  assert.equal(balance.body.credits.available, 0);
  const replay = await restart('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.credits, 0);
  assert.equal(s.calls.length, 1);
  const recovered = await reopened.readMetricsEvidence('ana');
  assert.deepEqual(recovered.creditRows, [{ wallet: 'trainer', status: 'matched' }]);
  assert.equal(recovered.creditPartial, false);
  assert.deepEqual((await reopened.readMetricsEvidence('ana', pendingAt)).creditRows, live.creditRows);
});

test('a failed acceptance write releases the sponsored reservation without recording a charge attempt', async t => {
  const cycle = { ownerId: 'admin', startsAt: 5, expiresAt: 9e12, buddyCredits: 1 };
  const s = setup(t, { routes: { memberCycle: () => cycle, ownerCycle: () => cycle } });
  await s.consent();
  const { fundingKey } = await s.status();
  const rename = fs.renameSync;
  const failed = t.mock.method(fs, 'renameSync', (source, dest) => {
    if (path.dirname(dest) === s.dir && dest.endsWith('.enc')) {
      throw Object.assign(new Error('simulated acceptance write failure'), { code: 'EIO' });
    }
    return rename(source, dest);
  });
  const requestId = s.id();
  const response = await s.chat({ requestId, fundingKey });
  failed.mock.restore();
  assert.equal(response.status, 503);
  assert.equal(s.calls.length, 0);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, []);
  const balance = await s.call('GET /api/buddy/personal-credits', 'admin');
  assert.equal(balance.body.credits.available, 1);
  assert.equal(balance.body.credits.used, 0);
  assert.equal((await s.chat({ requestId, fundingKey })).status, 200);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [{ wallet: 'trainer', status: 'matched' }]);
});

test('retrying the same request reuses its reservation when acceptance and rollback both fail', async t => {
  const cycle = { ownerId: 'admin', startsAt: 5, expiresAt: 9e12, buddyCredits: 2 };
  const s = setup(t, { routes: { memberCycle: () => cycle, ownerCycle: () => cycle } });
  await s.consent();
  const { fundingKey } = await s.status();
  const requestId = s.id();
  let ledgerWrites = 0;
  const rename = fs.renameSync;
  const failed = t.mock.method(fs, 'renameSync', (source, dest) => {
    const accountWrite = path.dirname(dest) === s.dir && dest.endsWith('.enc');
    const releaseWrite = dest.includes(path.sep + 'personal' + path.sep) && ++ledgerWrites === 2;
    if (accountWrite || releaseWrite) throw Object.assign(new Error('simulated double write failure'), { code: 'EIO' });
    return rename(source, dest);
  });
  const attempt = await s.chat({ requestId, fundingKey });
  failed.mock.restore();
  assert.equal(attempt.status, 503);
  assert.equal(ledgerWrites, 2);
  assert.equal(s.calls.length, 0);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, []);
  const balance = async () => (await s.call('GET /api/buddy/personal-credits', 'admin')).body.credits;
  assert.equal((await balance()).available, 1);

  const retried = await s.chat({ requestId, fundingKey });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.credits, 1);
  assert.equal((await s.chat({ requestId, fundingKey })).body.replayed, true);
  assert.equal(s.calls.length, 1);
  s.advance(31_000);
  assert.equal((await balance()).used, 1);
  assert.equal((await balance()).available, 1);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [{ wallet: 'trainer', status: 'matched' }]);
});

test('an individual recarga survives plan expiry and spends after the included balance, once', async t => {
  const s = setup(t, { routes: { topupsOffered: () => true } });
  await s.provision({ credits: 1, expiresAt: s.now() + 5000 });
  await s.consent();
  const grant = { userId: 'ana', orderId: 'buddy_topup_paid', credits: 3, active: true };
  assert.equal(s.api.wallet.eligible('ana'), true);
  assert.equal(s.api.wallet.eligible('caio'), false);
  s.api.wallet.setGrant(grant);
  s.api.wallet.setGrant(grant);
  assert.throws(() => s.api.wallet.setGrant({ ...grant, credits: 4 }));
  assert.equal((await s.status()).credits, 4);
  assert.deepEqual((await s.status()).topups, { available: 3, canBuy: true });
  assert.equal((await s.chat()).body.credits, 3);
  assert.equal((await s.status()).topups.available, 3);
  const requestId = s.id();
  assert.equal((await s.chat({ requestId })).body.credits, 2);
  assert.equal((await s.chat({ requestId })).body.replayed, true);
  assert.equal((await s.status()).topups.available, 2);
  assert.deepEqual((await s.status('caio')).history, []);
  assert.equal((await s.status('caio')).credits, 0);

  s.advance(6000);
  assert.equal(s.api.wallet.eligible('ana'), false);
  assert.equal((await s.chat()).body.code, 'plan-required');
  assert.deepEqual((await s.status()).topups, { available: 2, canBuy: false });
  await s.provision({ credits: 0 });
  const restored = await s.on(s.make())('GET /api/buddy', 'ana');
  assert.equal(restored.body.credits, 2);
  await s.call('DELETE /api/buddy/history');
  assert.equal((await s.status()).topups.available, 2);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [
    { wallet: 'manual', status: 'matched' }, { wallet: 'individual-extra', status: 'matched' },
  ]);
});

test('a top-up reversal cancels that reserved reply and restoration preserves prior debits', async t => {
  let provide;
  const s = setup(t, { answer: () => new Promise(resolve => { provide = resolve; }) });
  const grant = { userId: 'ana', orderId: 'buddy_topup_first', credits: 2, active: true };
  const other = { ...grant, orderId: 'buddy_topup_other', credits: 4 };
  await s.provision({ credits: 0 });
  await s.consent();
  s.api.wallet.setGrant(grant);
  s.api.wallet.setGrant(other);
  const first = s.chat();
  await Promise.resolve();
  provide(answer);
  assert.equal((await first).body.credits, 5);

  const blocked = s.chat();
  await Promise.resolve();
  assert.equal((await s.status()).credits, 4);
  s.api.wallet.setGrant({ ...grant, active: false });
  s.api.wallet.setGrant({ ...grant, active: false });
  provide(answer);
  assert.equal((await blocked).body.code, 'cancelled');
  assert.equal((await s.status()).credits, 4);
  assert.equal((await s.status()).history.length, 1);
  s.api.wallet.setGrant(grant);
  assert.equal((await s.status()).credits, 5);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [
    { wallet: 'individual-extra', status: 'matched' }, { wallet: 'individual-extra', status: 'matched' },
  ]);
});

test('group top-ups preserve a separate available balance, scope, Sandbox eligibility and exact lot holds', async t => {
  let provide;
  const sandbox = new Set(['ana', 'caio']);
  const routes = { sharedTopupConsumer: uid => sandbox.has(uid),
    topupSourcesOffered: (req, uid) => uid === 'ana' ? ['group'] : [] };
  const s = setup(t, { routes, answer: () => new Promise(resolve => { provide = resolve; }) });
  s.users.set('dora', { id: 'dora' });
  const opened = await s.call('PUT /api/admin/buddy/friends', 'admin', { ownerId: 'ana', action: 'start',
    revision: null, limit: 2, expiresAt: s.now() + DAY, memberIds: ['ana', 'caio', 'dora'] });
  assert.equal(opened.status, 200);
  const [target] = s.api.wallet.sharedTopupTargets('ana');
  assert.deepEqual(s.api.wallet.sharedTopupTargets('caio'), []);
  assert.match(target.targetKey, /^[\w-]{43}$/);
  assert.deepEqual((await s.status()).topupSources, ['group']);
  assert.equal((await s.status()).topups, undefined);
  const first = { userId: 'ana', target, orderId: 'group-extra-first', credits: 2, active: true };
  const second = { ...first, orderId: 'group-extra-second', credits: 1 };
  assert.equal(s.api.wallet.setSharedGrant({ ...first, userId: 'caio' }), false);
  assert.equal(s.api.wallet.setSharedGrant(first), true);
  assert.equal(s.api.wallet.setSharedGrant(first), true);
  assert.throws(() => s.api.wallet.setSharedGrant({ ...first, credits: 7 }), /amount changed/);
  const balance = async uid => (await s.status(uid)).fundingOptions.find(option => option.source === 'group');
  const chat = async (uid, requestId = s.id()) => s.chat({ requestId, funding: 'group', fundingKey: (await balance(uid)).fundingKey }, uid);
  for (const uid of ['ana', 'caio', 'dora']) await s.consent({}, uid);
  assert.equal((await balance('dora')).credits, 2);
  assert.equal((await balance('dora')).extraCredits, undefined);
  assert.deepEqual(await balance('caio'), { source: 'group', expiresAt: s.now() + DAY, credits: 4, monthlyCredits: 2, extraCredits: 2,
    fundingKey: (await balance('caio')).fundingKey });
  const requestId = s.id();
  const included = chat('caio', requestId);
  await new Promise(setImmediate);
  provide(answer);
  assert.equal((await included).body.credits, 3);
  assert.deepEqual([(await balance('caio')).monthlyCredits, (await balance('caio')).extraCredits], [1, 2]);
  assert.equal((await chat('caio', requestId)).body.replayed, true);
  s.users.get('ana').disabled = true;
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), []);
  assert.equal((await balance('caio')).credits, 1);
  const legacyDora = chat('dora');
  await new Promise(setImmediate);
  provide(answer);
  assert.equal((await legacyDora).body.credits, 0);
  assert.equal((await chat('dora')).body.code, 'insufficient-credits');
  s.users.get('ana').disabled = false;

  const active = chat('caio');
  await new Promise(setImmediate);
  provide(answer);
  assert.equal((await active).body.credits, 1);
  const held = chat('caio');
  await new Promise(setImmediate);
  assert.equal((await balance('ana')).credits, 0);
  assert.equal((await chat('ana')).body.code, 'insufficient-credits');
  assert.equal(s.api.wallet.setSharedGrant(second), true);
  assert.equal(s.api.wallet.setSharedGrant({ ...first, active: false }), true);
  assert.equal((await balance('ana')).credits, 1);
  assert.equal(s.api.wallet.setSharedGrant(first), true);
  provide(answer);
  assert.equal((await held).body.code, 'cancelled');
  assert.equal((await balance('caio')).credits, 2);
  assert.equal((await s.status('ana')).history.length, 0);
  assert.equal((await s.status('caio')).history.length, 2);
  assert.equal(JSON.stringify(await s.status('caio')).includes('group-extra'), false);
  assert.deepEqual((await s.api.readMetricsEvidence('caio')).creditRows, [
    { wallet: 'friends', status: 'matched' }, { wallet: 'group-extra', status: 'matched' }, { wallet: 'group-extra', status: 'matched' },
  ]);
});

test('monthly and prepaid holds count toward Personal quotas and stale revisions after credit changes', async t => {
  const cycle = { ownerId: 'admin', startsAt: 5, expiresAt: 9e12, buddyCredits: 1 };
  const links = new Map([['ana', 'ana-v1'], ['caio', 'caio-v1']]);
  const routes = {
    ownerCycle: uid => uid === 'admin' ? cycle : null,
    memberCycle: uid => uid === 'admin' ? cycle : links.has(uid) ? { ...cycle, grantId: links.get(uid) } : null,
    personalMembers: uid => uid === 'admin' ? [...links].map(([member, grantId]) => ({ uid: member, grantId })) : []
  };
  let provide;
  const s = setup(t, { routes, answer: () => new Promise(resolve => { provide = resolve; }) });
  const [target] = s.api.wallet.sharedTopupTargets('admin');
  assert.equal(target.scopeId, 'admin');
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), []);
  const grant = { userId: 'admin', target, orderId: 'personal-extra', active: true, credits: 2 };
  const url = '/api/buddy/personal-credits/allocations';
  const get = async (uid = 'admin') => (await s.call('GET ' + url, uid)).body;
  const allocate = (revision, a, c) => s.call('PUT ' + url, 'admin',
    { revision, allocations: [{ userId: 'ana', limit: a }, { userId: 'caio', limit: c }] });
  const send = async (uid, fundingKey) => s.chat({ funding: 'trainer', fundingKey: fundingKey ?? (await s.status(uid)).fundingKey }, uid);
  const withoutExtra = await get();
  assert.equal((await get('ana')).code, 'personal-cycle-required');
  assert.equal(withoutExtra.managed, false);
  assert.equal(s.api.wallet.setSharedGrant(grant), true);
  assert.equal((await allocate(withoutExtra.revision, 1, 0)).body.code, 'allocations-changed');
  assert.equal((await allocate((await get()).revision, 2, 2)).body.code, 'allocation-over-budget');
  const managed = await allocate((await get()).revision, 2, 1);
  assert.equal(managed.body.ownerAvailable, 0);
  assert.equal((await s.status('ana')).credits, 2);
  assert.equal((await s.status('caio')).credits, 1);
  await s.consent({}, 'ana');
  await s.consent({}, 'caio');
  const monthly = send('ana');
  await new Promise(setImmediate);
  provide(answer);
  assert.equal((await monthly).body.replayed, false);
  const caioKey = (await s.status('caio')).fundingKey;
  const extra = send('caio');
  await new Promise(setImmediate);
  const held = await get();
  assert.equal(held.students.find(row => row.userId === 'caio').pending, 1);
  assert.equal((await allocate(held.revision, 2, 0)).body.code, 'allocation-below-use');
  links.set('caio', 'caio-v2');
  assert.equal((await send('caio', caioKey)).body.code, 'funding-changed');
  provide(answer);
  assert.equal((await extra).body.code, 'cancelled');
  assert.equal((await s.status('caio')).credits, 0);

  const beforeRefund = await get();
  assert.equal(s.api.wallet.setSharedGrant({ ...grant, active: false }), true);
  assert.equal((await allocate(beforeRefund.revision, 1, 0)).body.code, 'allocations-changed');
  const afterRefund = await get();
  assert.equal(afterRefund.available, 0);
  assert.equal(afterRefund.used, 1);
  assert.equal(afterRefund.students.find(row => row.userId === 'ana').available, 0);
  assert.equal(s.api.wallet.setSharedGrant(grant), true);
  cycle.startsAt = s.now();
  const renewed = await get();
  assert.equal(renewed.managed, false);
  assert.equal(renewed.used, 0);
  assert.equal(renewed.available, 3);
  assert.deepEqual(s.api.wallet.sharedTopupTargets('admin'), [target]);
});

test('group quotas respect Sandbox eligibility, preserve cycle usage on re-link and permit redistribution', async t => {
  const sandbox = new Set(['ana', 'caio']);
  const s = setup(t, { routes: { sharedTopupConsumer: uid => sandbox.has(uid) } });
  s.users.set('dora', { id: 'dora' });
  const group = (await s.call('PUT /api/admin/buddy/friends', 'admin', { ownerId: 'ana', action: 'start',
    revision: null, limit: 1, expiresAt: s.now() + DAY, memberIds: ['ana', 'caio', 'dora'] })).body.group;
  const [target] = s.api.wallet.sharedTopupTargets('ana');
  s.api.wallet.setSharedGrant({ userId: 'ana', target, active: true, credits: 2, orderId: 'group_alloc' });
  const url = '/api/buddy/friends/allocations';
  const get = async (uid = 'ana') => (await s.call('GET ' + url, uid)).body;
  const allocate = (revision, a, d) => s.call('PUT ' + url, 'ana',
    { revision, allocations: [{ userId: 'caio', limit: a }, { userId: 'dora', limit: d }] });
  const before = await get();
  assert.equal(before.managed, false);
  assert.equal(before.available, 3);
  assert.equal((await get('caio')).code, 'group-cycle-required');
  assert.equal((await allocate(before.revision, 1, 2)).body.code, 'allocation-over-budget');
  assert.equal((await allocate(before.revision, 1, 1)).body.ownerAvailable, 1);
  await s.consent({}, 'caio');
  await s.consent({}, 'dora');
  const send = async uid => s.chat({ fundingKey: (await s.status(uid)).fundingKey }, uid);
  assert.equal((await send('caio')).status, 200);
  assert.equal((await send('caio')).body.code, 'insufficient-credits');
  assert.equal((await send('dora')).status, 200);
  const usage = await get();
  assert.equal(usage.used, 2);
  assert.deepEqual(usage.members.map(({ userId, used, available }) => [userId, used, available]),
    [['caio', 1, 0], ['dora', 1, 0]]);
  const remove = await s.call('DELETE /api/buddy/friends/members', 'ana', { memberId: 'caio', revision: group.revision });
  assert.equal(remove.status, 200);
  assert.deepEqual((await get()).members.map(row => row.userId), ['dora']);
  assert.equal((await s.call('PUT /api/admin/buddy/friends', 'admin', { ownerId: 'ana', action: 'update',
    revision: remove.body.group.revision, limit: 1, expiresAt: s.now() + DAY, memberIds: ['caio', 'dora', 'ana'] })).status, 200);
  assert.equal((await s.status('caio')).credits, 0);
  assert.equal((await get()).members.find(row => row.userId === 'caio').used, 1);
  assert.equal((await allocate((await get()).revision, 2, 1)).status, 200);
  assert.equal((await s.status('caio')).credits, 1);
  s.users.delete('caio');
  s.api.removeUser('caio');
  assert.equal((await get()).used, 2);
  assert.deepEqual((await get()).members.map(row => row.userId), ['dora']);
});

test('shared top-up settlement survives deleting a recipient during a storage failure', async t => {
  const scenarios = [
    { source: 'group', completed: true, failProofRename: true },
    { source: 'trainer', completed: true, failProofRename: false },
    { source: 'group', completed: false, failProofRename: false },
  ];
  for (const { source, completed, failProofRename } of scenarios) await t.test(`${source}, completed ${completed}`, async t => {
    const ownerId = 'ana';
    const memberId = 'caio';
    const cycle = { ownerId, startsAt: 5, expiresAt: 9e12, buddyCredits: 1 };
    const links = new Map([[memberId, 'caio-link'], ['dora', 'dora-link']]);
    const routes = source === 'trainer' ? {
      ownerCycle: uid => uid === ownerId ? cycle : null,
      memberCycle: uid => uid === ownerId ? cycle : links.has(uid) ? { ...cycle, grantId: links.get(uid) } : null,
      personalMembers: uid => uid === ownerId ? [...links].map(([member, grantId]) => ({ uid: member, grantId })) : [],
    } : {};
    let respond = async () => answer;
    const s = setup(t, { routes, answer: () => respond() });
    s.users.set('dora', { id: 'dora' });
    let group;
    if (source === 'group') {
      const opened = await s.call('PUT /api/admin/buddy/friends', 'admin', { ownerId, action: 'start', revision: null,
        limit: 1, expiresAt: s.now() + DAY, memberIds: [ownerId, memberId, 'dora'] });
      assert.equal(opened.status, 200);
      group = opened.body.group;
    }
    const [target] = s.api.wallet.sharedTopupTargets(ownerId);
    const lot = { userId: ownerId, target, active: true, credits: 2, orderId: 'original-shared-lot' };
    assert.equal(s.api.wallet.setSharedGrant(lot), true);
    assert.equal((await s.consent({}, memberId)).status, 200);
    const send = async () => s.chat({ funding: source, fundingKey: (await s.status(memberId)).fundingKey }, memberId);
    assert.equal((await send()).status, 200);
    assert.equal((await s.status(memberId)).fundingOptions[0].extraCredits, 2);
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    respond = () => { started.resolve(); return reply.promise; };
    const pending = send();
    await started.promise;

    const filesystemError = Object.assign(new Error('simulated credit storage interruption'), { code: 'EIO' });
    const rename = fs.renameSync;
    let blockLedger = true;
    const failure = t.mock.method(fs, 'renameSync', (from, to) => {
      if ((blockLedger && to.includes(path.sep + 'shared-topups' + path.sep)) ||
          (failProofRename && to.includes(path.sep + 'shared-topup-receipts' + path.sep))) throw filesystemError;
      return rename(from, to);
    });
    try {
      reply.resolve(completed ? answer : { code: 'provider-error' });
      assert.equal((await pending).status, 503);
      assert.equal((await s.status(memberId)).history.length, completed ? 2 : 1);
      if (group) {
        assert.equal((await s.call('DELETE /api/buddy/friends/members', ownerId,
          { memberId, revision: group.revision })).status, 200);
      } else links.delete(memberId);
      assert.equal((await s.status(memberId)).access, false);
      s.users.delete(memberId);
      s.api.removeUser(memberId);
      assert.equal((await s.call('GET /api/buddy', memberId)).status, 401);
      const removed = createBuddyStore({ dir: s.dir, secret: 'test-secret-for-encryption' }).readPersisted(memberId);
      assert.deepEqual(removed.history, []);
      assert.equal(removed.sponsorReceipt, undefined);

      const proofFiles = () => fs.readdirSync(s.dir, { recursive: true }).filter(file =>
        file.startsWith('shared-topup-receipts' + path.sep) && /\.enc(?:\.tmp)?$/.test(file));
      const files = proofFiles();
      assert.equal(files.length, completed ? 1 : 0);
      if (completed) {
        const filename = path.basename(files[0]);
        assert.equal(filename.endsWith('.tmp'), failProofRename);
        const key = deriveKey('budboost-buddy-shared-topups:test-secret-for-encryption');
        const proof = open(key, fs.readFileSync(path.join(s.dir, files[0]), 'utf8'), filename.replace(/\.tmp$/, ''));
        assert.match(proof, /^[\w-]{43}$/);
      }

      s.advance(31_000);
      const reopened = s.make(routes);
      const call = s.on(reopened);
      const url = source === 'group' ? '/api/buddy/friends/allocations' : '/api/buddy/personal-credits/allocations';
      const get = () => call('GET ' + url, ownerId);
      assert.equal((await get()).status, 503);
      assert.deepEqual(proofFiles(), files);
      blockLedger = false;
      if (failProofRename) {
        const file = path.join(s.dir, files[0]);
        const intact = fs.readFileSync(file);
        fs.writeFileSync(file, intact.subarray(0, 8));
        assert.equal((await get()).status, 503);
        assert.deepEqual(proofFiles(), files);
        fs.writeFileSync(file, intact);
      }
      const pool = (await get()).body;
      const remaining = completed ? 1 : 2;
      assert.deepEqual([pool.used, pool.available, pool.extraCredits], [completed ? 2 : 1, remaining, remaining]);
      assert.deepEqual(proofFiles(), []);
      assert.equal((await call('PUT ' + url, ownerId, {
        revision: pool.revision, allocations: [{ userId: 'dora', limit: 2 }],
      })).status, completed ? 409 : 200);
      assert.equal(reopened.wallet.setSharedGrant(lot), true);
      assert.equal(reopened.wallet.setSharedGrant({ ...lot, active: false }), true);
      assert.deepEqual([(await get()).body.used, (await get()).body.extraCredits], [pool.used, 0]);
      assert.equal(reopened.wallet.setSharedGrant(lot), true);
      assert.deepEqual([(await get()).body.used, (await get()).body.extraCredits], [pool.used, remaining]);
      s.users.delete(ownerId);
      reopened.removeUser(ownerId);
      assert.deepEqual(proofFiles(), []);
      const receiptRoot = path.join(s.dir, 'shared-topup-receipts');
      if (fs.existsSync(receiptRoot)) assert.deepEqual(fs.readdirSync(receiptRoot), []);
    } finally { failure.mock.restore(); }
  });
});

test('group credits stay with the original scope across invoice changes and expiration, and block closure', async t => {
  let pendingCheckout = true;
  let invoice;
  const s = setup(t, { routes: {
    sharedTopupGroupLocked: () => pendingCheckout, paidGroupCycle: () => invoice
  } });
  const start = s.now();
  const doGroup = (action, revision, time = s.now() + DAY) => s.call('PUT /api/admin/buddy/friends', 'admin',
    { action, revision, ownerId: 'ana', limit: 1, expiresAt: time, memberIds: ['ana', 'caio'] });
  const first = (await doGroup('start', null)).body.group;
  const [target] = s.api.wallet.sharedTopupTargets('ana');
  const grant = { userId: 'ana', target, orderId: 'group-renew', active: true, credits: 2 };
  const before = await s.status('caio');
  assert.equal((await doGroup('close', first.revision)).body.code, 'group-topups-active');
  s.advance(DAY + 1);
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), []);
  const second = (await doGroup('start', first.revision)).body.group;
  assert.equal(second.status, 'active');
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), [target]);
  assert.notEqual((await s.status('caio')).fundingKey, before.fundingKey);
  pendingCheckout = false;
  assert.equal(s.api.wallet.setSharedGrant(grant), true);
  assert.equal((await doGroup('close', second.revision)).body.code, 'group-topups-active');
  assert.equal((await s.status()).credits, 3);
  invoice = { billingId: 'invoice-other-than-group', startsAt: start + 2 * DAY, expiresAt: start + 3 * DAY, buddyCredits: 3 };
  s.advance(DAY);
  await s.consent({}, 'caio');
  const renewed = await s.status('caio');
  assert.notEqual(renewed.fundingKey, before.fundingKey);
  assert.equal(renewed.credits, 5);
  assert.equal((await s.chat({ funding: 'group', fundingKey: renewed.fundingKey }, 'caio')).body.credits, 4);
  assert.deepEqual((await s.api.readMetricsEvidence('caio')).creditRows, [{ wallet: 'group', status: 'matched' }]);
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), [target]);
  invoice = null;
  s.advance(DAY);
  assert.equal((await s.status('caio')).access, false);
  assert.equal((await doGroup('close', second.revision)).body.code, 'group-topups-active');
  assert.equal(s.api.wallet.setSharedGrant({ ...grant, active: false }), true);
  const closed = (await doGroup('close', second.revision)).body.group;
  const newGroup = (await doGroup('start', closed.revision)).body.group;
  assert.equal(newGroup.status, 'active');
  assert.notEqual(s.api.wallet.sharedTopupTargets('ana')[0].scopeId, target.scopeId);
  assert.equal(s.api.wallet.setSharedGrant(grant), false);
  assert.equal((await s.status('caio')).credits, 1);
  s.users.delete('ana');
  s.api.removeUser('ana');
  assert.deepEqual(s.api.wallet.sharedTopupTargets('ana'), []);
  assert.equal(s.api.wallet.setSharedGrant(grant), false);
  assert.equal(s.api.wallet.setSharedGrant({ ...grant, active: false }), true);
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'shared-topups')), []);
});

test('a failed prepaid grant settlement and an immediate refund still account for the durable completed answer once', async t => {
  const cycle = { ownerId: 'admin', startsAt: 42, expiresAt: 9e12, buddyCredits: 0 };
  const routes = { memberCycle: () => cycle, ownerCycle: uid => uid === 'admin' ? cycle : null,
    personalMembers: () => [{ uid: 'ana', grantId: 'v1' }] };
  let provide;
  const s = setup(t, { routes, answer: () => new Promise(resolve => { provide = resolve; }) });
  const [target] = s.api.wallet.sharedTopupTargets('admin');
  const grant = { userId: 'admin', target, orderId: 'settle_first', active: true, credits: 2 };
  s.api.wallet.setSharedGrant(grant);
  await s.consent();
  const { fundingKey } = await s.status();
  const requestId = s.id();
  const pending = s.chat({ fundingKey, requestId });
  await new Promise(setImmediate);
  const rename = fs.renameSync;
  const failed = t.mock.method(fs, 'renameSync', (source, dest) => {
    if (dest.includes(path.sep + 'shared-topups' + path.sep)) throw Object.assign(new Error('simulated interruption'), { code: 'EIO' });
    return rename(source, dest);
  });
  provide(answer);
  assert.equal((await pending).status, 503);
  failed.mock.restore();
  const restarted = s.make(routes);
  assert.deepEqual((await restarted.readMetricsEvidence('ana')).creditRows, [
    { wallet: 'trainer-extra', status: 'pending' },
  ]);
  assert.equal(restarted.wallet.setSharedGrant({ ...grant, active: false }), true);
  assert.equal(restarted.wallet.setSharedGrant(grant), true);
  const request = s.on(restarted);
  const replay = await request('POST /api/buddy/chat', 'ana', { requestId, question, fundingKey });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.credits, 1);
  assert.equal(s.calls.length, 1);
  assert.deepEqual((await restarted.readMetricsEvidence('ana')).creditRows, [
    { wallet: 'trainer-extra', status: 'matched' },
  ]);
  s.users.delete('ana');
  restarted.removeUser('ana');
  assert.deepEqual((await restarted.readMetricsEvidence('ana')).creditRows, []);
  const balance = await request('GET /api/buddy/personal-credits/allocations', 'admin');
  assert.equal(balance.body.used, 1);
  assert.equal(balance.body.available, 1);
  assert.deepEqual(balance.body.students, []);
});

test('credit evidence follows account-scoped request identities and an independent 30-day retention', async t => {
  const s = setup(t);
  await s.provision({ credits: 2 });
  await s.provision({ userId: 'caio', credits: 1 });
  await s.consent();
  await s.consent({}, 'caio');
  const requestId = s.id();
  const match = [{ wallet: 'manual', status: 'matched' }];
  assert.equal((await s.chat({ requestId }, 'ana')).body.credits, 1);
  assert.equal((await s.chat({ requestId }, 'caio')).body.credits, 0);
  assert.equal((await s.chat({ requestId }, 'caio')).body.replayed, true);
  assert.equal((await s.chat({}, 'caio')).body.code, 'insufficient-credits');
  for (const id of ['ana', 'caio']) assert.deepEqual((await s.api.readMetricsEvidence(id)).creditRows, match);
  await s.call('DELETE /api/buddy/history', 'ana');
  const cleared = await s.api.readMetricsEvidence('ana');
  assert.deepEqual(cleared.activity, []);
  assert.deepEqual(cleared.creditRows, match);
  s.advance(30 * DAY - 1);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, match);
  s.advance(2);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, []);
  assert.deepEqual((await s.api.readMetricsEvidence('caio')).creditRows, []);
});

test('individual subscription debit is matched in its paid cycle rather than the manual balance', async t => {
  const invoice = { billingId: 'fixture-subscription-not-the-account', startsAt: 5, expiresAt: 9e12, buddyCredits: 1 };
  const s = setup(t, { routes: { paidIndividualCycle: uid => uid === 'ana' ? invoice : null } });
  await s.provision({ credits: 2 });
  await s.consent();
  const result = await s.chat();
  assert.equal(result.body.credits, 2);
  assert.equal((await s.status()).spentCredits, 0);
  assert.deepEqual((await s.api.readMetricsEvidence('ana')).creditRows, [{ wallet: 'individual', status: 'matched' }]);
});

test('an unreadable sponsored ledger is unverifiable without changing the independently matched local evidence', async t => {
  const cycle = { ownerId: 'admin', startsAt: 5, expiresAt: 9e12, buddyCredits: 2 };
  const s = setup(t, { routes: { memberCycle: () => cycle, ownerCycle: () => cycle } });
  await s.provision();
  await s.consent();
  assert.equal((await s.chat()).status, 200);
  const trainer = (await s.status()).fundingOptions.find(option => option.source === 'trainer');
  assert.equal((await s.chat({ funding: 'trainer', fundingKey: trainer.fundingKey })).status, 200);
  const ledgerDir = path.join(s.dir, 'personal');
  const files = fs.readdirSync(ledgerDir, { recursive: true }).filter(file => file.endsWith('.enc'));
  assert.equal(files.length, 1);
  fs.writeFileSync(path.join(ledgerDir, files[0]), 'unreadable encrypted fixture');
  const evidence = await s.api.readMetricsEvidence('ana');
  assert.equal(evidence.activity.length, 2);
  assert.deepEqual(evidence.creditRows, [
    { wallet: 'manual', status: 'matched' }, { wallet: 'trainer', status: 'unverifiable' },
  ]);
  assert.equal(evidence.creditPartial, true);
});

test('an interrupted reservation is released after its lease without a duplicate call', async t => {
  let provide;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const s = setup(t, { answer: () => { signalStarted(); return new Promise(resolve => { provide = resolve; }); } });
  await s.provision();
  await s.consent();
  const requestId = s.id();
  const pending = s.chat({ requestId });
  await started;
  s.advance(31_000);
  const call = s.on(s.make());
  const status = await call('GET /api/buddy');
  assert.equal(status.body.credits, balance);
  assert.equal((await call('POST /api/buddy/chat', 'ana', { requestId, question })).body.code, 'interrupted');
  provide(answer);
  assert.equal((await pending).body.code, 'interrupted');
  assert.equal(s.calls.length, 1);
});

test('the encrypted record is private on disk, fails closed and is removed with the account', async t => {
  const s = setup(t);
  await s.provision();
  await s.consent();
  await s.chat();
  const [file] = fs.readdirSync(s.dir).map(name => path.join(s.dir, name));
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes(question), false);
  assert.equal(raw.includes(answer.answer), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, 'corrupted');
  await assert.rejects(s.api.readActivity('ana'), { message: 'Buddy storage unavailable' });
  const stderr = t.mock.method(console, 'error', () => {});
  assert.equal((await s.chat()).body.code, 'storage-error');
  assert.equal(s.calls.length, 1);
  assert.equal(stderr.mock.calls.length, 1);
  fs.writeFileSync(file + '.tmp', raw, { mode: 0o600 });
  s.api.removeUser('ana');
  assert.deepEqual(fs.readdirSync(s.dir), []);
  assert.equal((await s.status()).credits, 0);
  assert.deepEqual((await s.status()).history, []);
  assert.deepEqual(await s.api.readActivity('ana'), []);
});

test('rejects expired, future, malformed and oversized inputs and enforces the durable daily limit', async t => {
  const s = setup(t);
  await s.provision({ credits: 40 });
  await s.consent();
  assert.equal((await s.chat({ requestId: '123' })).status, 400);
  assert.equal((await s.chat({ question: 'a'.repeat(1401) })).status, 400);
  assert.equal((await s.chat({ requestId: String(s.now() - DAY) + '-' + randomUUID() })).body.code, 'stale-request');
  assert.equal((await s.chat({ requestId: String(s.now() + HOUR) + '-' + randomUUID() })).body.code, 'stale-request');
  for (let i = 0; i < 30; i++) {
    assert.equal((await s.chat()).status, 200);
    s.advance(2 * 60_000);
  }
  const restart = s.on(s.make());
  const refused = await restart('POST /api/buddy/chat', 'ana', { requestId: s.id(), question });
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers['Retry-After']) > 0);
  assert.equal(s.calls.length, 30);
});
