import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBuddyRoutes } from '../coach/buddy/routes.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const answer = { ok: true, answer: 'Comece com uma caminhada curta.', sources: [{ title: 'Guia', url: 'https://www.who.int/' }] };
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
  const requestId = s.id();
  const pending = s.chat({ requestId });
  await started;
  assert.equal((await s.status()).credits, 0);
  assert.equal((await s.status()).spentCredits, 0);
  const endpoint = '/api/admin/buddy/access';
  const committed = await s.call('GET ' + endpoint, 'admin', undefined, endpoint + '?userId=ana');
  assert.equal(committed.body.credits, 1);
  assert.equal((await s.chat({ requestId })).body.code, 'pending');
  assert.equal((await s.chat()).body.code, 'pending');
  assert.equal((await s.chat({ requestId, question: 'Outra pergunta' })).body.code, 'request-conflict');
  assert.equal((await s.provision({ credits: 7 })).body.code, 'pending');
  provide(answer);

  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.body.replayed, false);
  assert.equal(res.body.message.answer, answer.answer);
  assert.equal((await s.status()).spentCredits, 1);
  assert.equal((await s.status()).history.length, 1);
  assert.deepEqual((await s.status('caio')).history, []);
  assert.equal((await s.chat({ requestId }, 'caio')).body.code, 'plan-required');

  const restarted = s.on(s.make());
  const replay = await restarted('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { ...res.body, replayed: true });
  assert.equal((await s.provision({ credits: 7, expectedSpentCredits: 0 })).body.code, 'balance-changed');
  assert.equal(s.calls.length, 1);
});

test('errors refund credits and filter the provider details from responses and history', async t => {
  let fail = 'exception';
  const s = setup(t, { answer: () => {
    if (fail === 'exception') throw new Error('provider details');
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
});

test('consent revocation cancels in-flight replies even if the provider ignores abort', async t => {
  let provide;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const s = setup(t, {
    routes: { readTrainingState: () => ({ workouts: [], weekTarget: 3 }) },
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
});

test('progress consent is off for existing chats, requires its own version and stays scoped to each account', async t => {
  const reads = [];
  const profiles = {
    ana: {
      firstName: 'Nome privado', weekStart: 1, weekTarget: 4, weight: 70, reminder: { tz: 'America/Belem' },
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
  const s = setup(t);
  await s.provision();
  await s.consent();
  fs.writeFileSync(path.join(s.dir, 'friends.enc'), 'not an entitlement', { mode: 0o600 });
  assert.deepEqual((await s.status()).fundingOptions.map(option => option.source), ['individual']);
  assert.equal((await s.chat({ funding: 'group' })).body.code, 'storage-error');
  assert.equal((await s.chat()).body.credits, balance - 1);
  assert.equal((await s.status('caio')).code, 'storage-error');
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
  s.advance(31_000);
  const restart = s.on(s.make(routes));
  const balance = await restart('GET /api/buddy/personal-credits', 'admin');
  assert.equal(balance.body.credits.used, 1);
  assert.equal(balance.body.credits.available, 0);
  const replay = await restart('POST /api/buddy/chat', 'ana', { requestId, question });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.credits, 0);
  assert.equal(s.calls.length, 1);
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
  const stderr = t.mock.method(console, 'error', () => {});
  assert.equal((await s.chat()).body.code, 'storage-error');
  assert.equal(s.calls.length, 1);
  assert.equal(stderr.mock.calls.length, 1);
  fs.writeFileSync(file + '.tmp', raw, { mode: 0o600 });
  s.api.removeUser('ana');
  assert.deepEqual(fs.readdirSync(s.dir), []);
  assert.equal((await s.status()).credits, 0);
  assert.deepEqual((await s.status()).history, []);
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
