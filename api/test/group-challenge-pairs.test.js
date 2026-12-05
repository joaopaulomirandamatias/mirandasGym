import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';
import { ChallengeError } from '../challenges/limits.js';
import { canSeePairEvent, createPairRoutes } from '../challenges/pair-routes.js';
import { createChallengeRoutes } from '../challenges/routes.js';
import { createSocialRoutes } from '../challenges/social-routes.js';
import { memberView } from '../challenges/social.js';
import { createChallengeStore, withoutMember } from '../challenges/store.js';

const ID = 'group-fixture';
const WHEN = Date.parse('2026-12-08T15:00:00Z');
const WEEK = '2026-12-07';
const token = () => randomBytes(16).toString('base64url');
const notFound = () => new ChallengeError(404, 'challenge-not-found', 'Desafio não encontrado.');
const dayAt = (at, timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const phase = (group, today) => today < group.startDate ? 'upcoming' : today > group.endDate ? 'ended' : 'open';

function fixture(t, group = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-challenge-pairs-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let at = WHEN;
  let store = createChallengeStore(dataDir);
  let routes;
  const users = new Map(['ana', 'bia', 'caio', 'duda'].map(id => [id, { id, name: id.toUpperCase(), private: 'never-project' }]));
  const seeded = { id: ID, organizerId: 'caio', startDate: '2026-12-01', endDate: '2026-12-27',
    timeZone: 'America/Belem', members: [...users.keys()].map(userId => ({ userId })), checkins: [], ...group };
  store.save(seeded);
  const events = [];

  const viewerOf = (group, uid) => memberView(group, uid, id => users.has(id) && !users.get(id).disabled);
  const person = id => ({ id, name: users.get(id)?.name ?? '' });
  const current = (id = ID) => store.read().find(group => group.id === id);
  const groupOf = (id, uid) => {
    const group = current(id);
    if (!group?.members.some(row => row.userId === uid)) throw notFound();
    return group;
  };
  const visible = event => canSeePairEvent(current(event.challengeId), event, { now: at, viewerOf, dayAt, phase });
  const json = (_res, status, body) => ({ status, body });
  const guard = (_budget, handler) => async ({ uid, args, query }) => {
    const user = users.get(uid);
    if (!user || user.disabled) return json(null, 401, { code: 'not-signed-in' });
    // Production guard reads the request and then runs the synchronous mutation.
    await Promise.resolve();
    try { return await handler({ user, body: args, res: null, query: new URLSearchParams(query) }); }
    catch (error) {
      if (!(error instanceof ChallengeError)) throw error;
      return json(null, error.status, { code: error.code, error: error.message });
    }
  };
  function compose() {
    const shared = { store, guard, json, groupOf, viewerOf, person, notFound };
    routes = {
      ...createPairRoutes({ ...shared, now: () => at, token, dayAt, phase,
        socialEvent(event) {
          // Event emission happens after the relation was written, so the notification ACL
          // can confirm it immediately, even when responding to the very first invite.
          assert.equal(visible(event), true);
          events.push(event);
        } }),
      ...createSocialRoutes({ ...shared, relationshipsFor: viewer => viewer.relationships() })
    };
  }
  compose();
  return {
    users, events, current, visible, dataDir,
    read: (uid, id = ID) => routes['GET /api/challenges/pair']({ uid, query: { id } }),
    action: (uid, operation, params, id = ID) => routes['POST /api/challenges/pair']({ uid, args: { id, operation, ...params } }),
    interact: (uid, operation, userId) => routes['POST /api/challenges/relationship']({ uid, args: { id: ID, operation, userId } }),
    at: time => { at = typeof time === 'number' ? time : Date.parse(time); },
    addGroup: id => store.save({ ...seeded, id }),
    update: changes => store.save({ ...current(), ...changes }),
    leave: uid => store.save(withoutMember(current(), uid)),
    removeAccount(uid) { users.delete(uid); return store.removeUser(uid); },
    deleteChallenge() { store.remove(ID); },
    restart() { store = createChallengeStore(dataDir); compose(); }
  };
}

async function pair(f) {
  const invited = await f.action('ana', 'invite', { userId: 'bia' });
  assert.equal(invited.status, 200);
  const pairId = invited.body.pair.id;
  assert.equal((await f.action('bia', 'accept', { pairId })).status, 200);
  return pairId;
}

test('invite and acceptance are directional, durable, and visible only to the two members', async t => {
  const f = fixture(t);
  assert.equal((await f.read(null)).status, 401);
  assert.equal((await f.read('ana', 'unrelated')).status, 404);
  const { body } = await f.action('ana', 'invite', { userId: 'bia' });
  assert.deepEqual(body, { pair: { id: body.pair.id, status: 'outgoing', partner: { id: 'bia', name: 'BIA' }, goal: null, cheers: [] },
    available: [{ id: 'bia', name: 'BIA' }, { id: 'caio', name: 'CAIO' }, { id: 'duda', name: 'DUDA' }], weekStart: WEEK });
  const pairId = body.pair.id;
  assert.equal((await f.action('ana', 'invite', { userId: 'bia' })).body.pair.id, pairId);
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0], { id: `pair-invite:${pairId}`, kind: 'pair-invite', challengeId: ID, actorId: 'ana', ownerId: 'bia', pairId });
  f.restart();
  assert.equal((await f.read('bia')).body.pair.status, 'incoming');
  assert.equal((await f.read('caio')).body.pair, null);
  assert.equal((await f.action('duda', 'accept', { pairId })).status, 404);
  assert.equal((await f.action('ana', 'accept', { pairId })).status, 404);
  await f.addGroup('other');
  assert.equal((await f.action('bia', 'accept', { pairId }, 'other')).status, 404);
  assert.equal((await f.action('bia', 'accept', { pairId })).body.pair.status, 'active');
  assert.equal((await f.action('bia', 'accept', { pairId })).body.pair.status, 'active');
  assert.equal(f.visible(f.events[0]), false);
  assert.equal((await f.read('ana')).body.pair.status, 'active');
  assert.equal(f.events.length, 1);
});

test('the candidate roster does not disclose occupancy and all unavailable targets get the same error', async t => {
  const f = fixture(t);
  const before = (await f.read('caio')).body;
  await pair(f);
  assert.deepEqual((await f.read('caio')).body, before);
  const busy = await f.action('caio', 'invite', { userId: 'bia' });
  assert.equal(busy.status, 409);
  assert.deepEqual(await f.action('caio', 'invite', { userId: 'unknown' }), busy);
  assert.deepEqual(await f.action('caio', 'invite', { userId: 'caio' }), busy);
  await f.interact('duda', 'block', 'caio');
  assert.deepEqual(await f.action('caio', 'invite', { userId: 'duda' }), busy);
  f.users.get('duda').disabled = true;
  assert.deepEqual(await f.action('caio', 'invite', { userId: 'duda' }), busy);
  assert.deepEqual((await f.read('caio')).body.available.map(member => member.id), ['ana', 'bia']);
  assert.equal((await f.action('caio', ['invite'], { userId: 'bia', pairId: token() })).status, 400);
});

test('a weekly goal needs matching partner consent and counts eligible days as one private total', async t => {
  const f = fixture(t);
  const pairId = await pair(f);
  const checkin = (userId, createdAt, extra = {}) => ({ id: token(), userId, day: dayAt(createdAt, 'America/Belem'), createdAt,
    status: 'approved', shareWithGroup: true, ...extra });
  const eligible = checkin('bia', WHEN + 24 * 3600_000);
  const checkins = [
    checkin('ana', WHEN - 1), checkin('bia', WHEN), checkin('ana', WHEN + 1), checkin('ana', WHEN + 2),
    checkin('bia', WHEN + 3), eligible,
    checkin('duda', WHEN + 1), checkin('ana', WHEN + 24 * 3600_000, { shareWithGroup: false }),
    checkin('ana', WHEN + 24 * 3600_000, { shareWithGroup: undefined }),
    checkin('ana', WHEN + 24 * 3600_000, { status: 'pending' }),
    checkin('ana', WHEN + 24 * 3600_000, { status: 'rejected' }),
    checkin('ana', WHEN + 24 * 3600_000, { audienceLocked: true }),
    checkin('ana', WHEN + 48 * 3600_000)
  ];
  f.at('2026-12-09T16:00:00Z');
  f.update({ checkins });
  const goal = (uid, operation, targetDays, weekStart = WEEK) => f.action(uid, operation, { pairId, targetDays, weekStart });
  assert.equal((await goal('ana', 'goal', 15)).status, 400);
  assert.equal((await f.action('ana', 'goal', { pairId, targetDays: 6 })).status, 400);
  assert.equal((await goal('ana', 'goal', 6)).body.pair.goal.completedDays, 0);
  assert.equal((await goal('caio', 'confirm-goal', 6)).status, 404);
  assert.equal((await goal('ana', 'confirm-goal', 6)).status, 409);
  await goal('ana', 'goal', 7);
  assert.equal((await goal('bia', 'confirm-goal', 6)).status, 409);
  assert.deepEqual((await goal('bia', 'confirm-goal', 7)).body.pair.goal,
    { targetDays: 7, weekStart: WEEK, confirmed: true, proposedByMe: false, completedDays: 3 });
  assert.equal((await goal('ana', 'goal', 7)).body.pair.goal.confirmed, true);
  assert.deepEqual((await f.read('ana')).body.pair.goal,
    { targetDays: 7, weekStart: WEEK, confirmed: true, proposedByMe: true, completedDays: 3 });
  assert.ok(!JSON.stringify((await f.read('ana')).body).includes(eligible.id));
  f.update({ checkins: checkins.map(row => row === eligible ? { ...row, shareWithGroup: false } : row) });
  f.restart();
  assert.equal((await f.read('ana')).body.pair.goal.completedDays, 2);
  assert.equal((await f.read('duda')).body.pair, null);
});

test('Sunday night rolls over at local midnight and rejects a stale goal confirmation', async t => {
  const f = fixture(t);
  const pairId = await pair(f);
  f.at('2026-12-14T02:59:59Z');
  const goal = (uid, operation, weekStart) => f.action(uid, operation, { pairId, targetDays: 7, weekStart });
  assert.equal((await f.read('ana')).body.weekStart, WEEK);
  assert.equal((await goal('ana', 'goal', WEEK)).status, 200);
  f.at('2026-12-14T03:00:00Z');
  assert.deepEqual((await f.read('bia')).body.pair.goal, null);
  assert.equal((await f.read('bia')).body.weekStart, '2026-12-14');
  assert.equal((await goal('bia', 'confirm-goal', WEEK)).status, 409);
  assert.equal((await goal('ana', 'goal', WEEK)).status, 409);
  assert.equal((await goal('bia', 'goal', '2026-12-14')).status, 200);
  assert.equal((await goal('ana', 'confirm-goal', '2026-12-14')).body.pair.goal.confirmed, true);
});

test('cheers stay private, deduplicate retries, and enforce a local-day limit', async t => {
  const f = fixture(t);
  const pairId = await pair(f);
  const cheer = (uid, code) => f.action(uid, 'cheer', { pairId, code });
  assert.equal((await cheer('caio', 'boa')).status, 404);
  assert.equal((await cheer('ana', 'personal message')).status, 400);
  const first = (await cheer('ana', 'boa')).body.pair.cheers;
  assert.deepEqual(first, [{ id: first[0].id, mine: true, code: 'boa', createdAt: WHEN }]);
  assert.deepEqual((await cheer('ana', 'boa')).body.pair.cheers, first);
  assert.equal((await cheer('ana', 'bora')).status, 429);
  f.at(WHEN + 5000);
  assert.equal((await cheer('ana', 'constancia')).status, 200);
  f.at(WHEN + 10_000);
  assert.equal((await cheer('ana', 'bora')).status, 200);
  f.at(WHEN + 15_000);
  assert.equal((await cheer('ana', 'boa')).status, 429);
  assert.equal((await cheer('bia', 'boa')).status, 200);
  assert.equal((await f.read('bia')).body.pair.cheers.filter(item => item.mine).length, 1);
  assert.deepEqual(f.events.slice(1).map(event => [event.kind, event.actorId, event.ownerId]),
    [['pair-cheer', 'ana', 'bia'], ['pair-cheer', 'ana', 'bia'], ['pair-cheer', 'ana', 'bia'], ['pair-cheer', 'bia', 'ana']]);
  assert.equal(f.visible(f.events[1]), true);
  assert.equal(f.visible({ ...f.events[1], ownerId: 'caio' }), false);
  assert.equal(f.visible({ ...f.events[1], id: 'other-cheer' }), false);
  f.at('2026-12-09T03:00:00Z');
  assert.equal((await cheer('ana', 'boa')).status, 200);
});

test('blocking purges the relation, data, and visibility even after unblock and restart', async t => {
  const f = fixture(t);
  const pairId = await pair(f);
  await f.action('ana', 'goal', { pairId, targetDays: 3, weekStart: WEEK });
  await f.action('bia', 'cheer', { pairId, code: 'bora' });
  const event = f.events.at(-1);
  await f.interact('ana', 'block', 'bia');
  assert.equal(f.visible(event), false);
  assert.equal((await f.action('bia', 'cheer', { pairId, code: 'boa' })).status, 404);
  await f.interact('ana', 'unblock', 'bia');
  f.restart();
  assert.equal((await f.read('bia')).body.pair, null);
  assert.deepEqual(f.current().pairs, []);
  assert.ok(!fs.readFileSync(path.join(f.dataDir, 'challenges', 'state.json'), 'utf8').includes(pairId));
  const second = await pair(f);
  assert.notEqual(second, pairId);
  assert.equal((await f.read('ana')).body.pair.goal, null);
  assert.deepEqual((await f.read('bia')).body.pair.cheers, []);
  assert.equal(f.visible(event), false);
});

test('ending, departure and account deletion remove private history and invalidate alert IDs', async t => {
  const f = fixture(t);
  const pending = (await f.action('ana', 'invite', { userId: 'bia' })).body.pair.id;
  assert.equal((await f.action('bia', 'end', { pairId: pending })).body.pair, null);
  assert.equal(f.visible(f.events[0]), false);
  const accepted = await pair(f);
  await f.action('ana', 'cheer', { pairId: accepted, code: 'boa' });
  assert.equal((await f.action('ana', 'end', { pairId: accepted })).body.pair, null);
  const active = await pair(f);
  await f.action('bia', 'goal', { pairId: active, targetDays: 3, weekStart: WEEK });
  f.leave('bia');
  assert.equal((await f.read('ana')).body.pair, null);
  assert.equal((await f.read('bia')).status, 404);
  assert.deepEqual(f.current().pairs, []);
  const otherPair = (await f.action('ana', 'invite', { userId: 'duda' })).body.pair.id;
  await f.action('duda', 'accept', { pairId: otherPair });
  f.removeAccount('duda');
  f.restart();
  assert.equal((await f.read('ana')).body.pair, null);
  assert.deepEqual(f.current().pairs, []);
  assert.equal(f.events.some(f.visible), false);
  f.deleteChallenge();
  assert.equal((await f.read('ana')).status, 404);
});

test('expired invites release both slots, and the ended challenge exposes no pair or further action', async t => {
  const f = fixture(t);
  const pending = (await f.action('ana', 'invite', { userId: 'bia' })).body.pair.id;
  f.at('2026-12-15T15:00:00Z');
  assert.equal(f.visible(f.events[0]), false);
  assert.equal((await f.read('bia')).body.pair, null);
  assert.equal((await f.action('bia', 'accept', { pairId: pending })).status, 404);
  const active = await pair(f);
  await f.action('ana', 'cheer', { pairId: active, code: 'boa' });
  f.at('2026-12-28T02:59:00Z');
  assert.equal((await f.read('ana')).body.pair.status, 'active');
  f.at('2026-12-28T03:00:00Z');
  assert.equal((await f.read('ana')).body.pair, null);
  assert.deepEqual((await f.read('ana')).body.available, []);
  assert.equal((await f.action('ana', 'cheer', { pairId: active, code: 'bora' })).status, 409);
  assert.equal(f.events.some(f.visible), false);
});

test('concurrent invitations cannot reserve the same member, and canceling cannot bypass the invite budget', async t => {
  const f = fixture(t);
  const results = await Promise.all([f.action('ana', 'invite', { userId: 'bia' }), f.action('caio', 'invite', { userId: 'bia' })]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(f.current().pairs.length, 1);
  const first = results[0].body.pair.id;
  await f.action('ana', 'end', { pairId: first });
  for (let index = 0; index < 5; index++) {
    const sent = await f.action('ana', 'invite', { userId: 'bia' });
    assert.equal(sent.status, 200);
    await f.action('ana', 'end', { pairId: sent.body.pair.id });
  }
  assert.equal((await f.action('ana', 'invite', { userId: 'bia' })).status, 429);
  f.at(WHEN + 3600_000);
  assert.equal((await f.action('ana', 'invite', { userId: 'bia' })).status, 200);
});

test('the composed inbox and reaction push revalidate the pair and never expose private event references', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-challenge-pair-alerts-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = token();
  const members = ['ana', 'bia', 'caio'].map(userId => ({ userId }));
  createChallengeStore(dataDir).save({ id, organizerId: 'caio', title: 'Grupo de teste', timeZone: 'America/Belem',
    startDate: '2026-12-01', endDate: '2026-12-27', members, checkins: [] });
  const users = new Map(members.map(({ userId }) => [userId, { id: userId, name: userId.toUpperCase() }]));
  const sends = [];
  let at = WHEN;
  let alerts;
  const common = { dataDir, now: () => at, userById: uid => users.get(uid), readSession: req => users.get(req.uid),
    readState: () => ({}), json: (_res, status, body) => ({ status, body }), async readBody(req) { return req.body; } };
  const app = createChallengeRoutes({ ...common, onSocialEvent: event => alerts.record(event) });
  alerts = createChallengeAlerts({ ...common, social: app.social, browserTarget: uid => `browser-${uid}`,
    async sendPush(uid, payload, target) { sends.push({ uid, payload, target }); }, onError(error) { assert.fail(error); } });
  t.after(() => { app.stop(); alerts.stop(); });

  const call = (uid, method, endpoint, body, target = app) => target.routes[`${method} /api/challenges/${endpoint}`]({
    uid, headers: {}, url: `/api/challenges/${endpoint}?${new URLSearchParams({ id })}`, body: body && { id, ...body }
  }, {});
  const inbox = uid => call(uid, 'GET', 'alerts', null, alerts);
  const preference = body => call('bia', 'PATCH', 'alerts/preference', body, alerts);
  await preference({ delivery: 'immediate', pushKinds: ['comment'] });
  const { body: { pair: { id: pairId } } } = await call('ana', 'POST', 'pair', { operation: 'invite', userId: 'bia' });
  const { body: { items: [invite] } } = await inbox('bia');
  assert.equal(invite.kind, 'pair-invite');
  assert.equal(invite.pairId, undefined);
  assert.equal(invite.pairEventId, undefined);
  assert.ok(!invite.id.includes(pairId));
  assert.deepEqual((await inbox('caio')).body.items, []);
  await alerts.tick();
  assert.deepEqual(sends, []);
  assert.equal((await call('bia', 'POST', 'pair', { operation: 'accept', pairId })).status, 200);
  assert.deepEqual((await inbox('bia')).body.items, []);
  assert.equal((await preference({ pushKinds: ['reaction'] })).body.delivery, 'immediate');
  await call('ana', 'POST', 'pair', { operation: 'cheer', pairId, code: 'boa' });
  const { body: { items: [encouragement] } } = await inbox('bia');
  assert.equal(encouragement.kind, 'pair-cheer');
  assert.equal(encouragement.code, undefined);
  await alerts.tick();
  assert.deepEqual(sends, [{ uid: 'bia', target: 'browser-bia', payload: {
    title: 'BudBoost', body: 'Você tem novidade em um desafio.', tag: `budboost-challenge-${id}`, challengeId: id
  } }]);

  at += 16 * 60_000;
  await call('ana', 'POST', 'pair', { operation: 'cheer', pairId, code: 'bora' });
  await call('bia', 'POST', 'relationship', { operation: 'block', userId: 'ana' });
  assert.deepEqual((await inbox('bia')).body.items, []);
  assert.equal((await call('bia', 'POST', 'alerts/read', { alertId: encouragement.id }, alerts)).status, 404);
  await alerts.tick();
  assert.equal(sends.length, 1);

  await call('bia', 'POST', 'relationship', { operation: 'unblock', userId: 'ana' });
  const second = await call('ana', 'POST', 'pair', { operation: 'invite', userId: 'bia' });
  assert.equal(second.status, 200);
  const nextId = second.body.pair.id;
  assert.notEqual(nextId, pairId);
  await call('bia', 'POST', 'pair', { operation: 'accept', pairId: nextId });
  await call('ana', 'POST', 'pair', { operation: 'cheer', pairId: nextId, code: 'constancia' });
  assert.equal((await inbox('bia')).body.items.length, 1);
  await call('bia', 'POST', 'leave', {});
  assert.equal((await inbox('bia')).status, 404);
  assert.equal((await call('ana', 'GET', 'pair')).body.pair, null);
  await alerts.tick();
  assert.equal(sends.length, 1);
});
