import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';
import { createChallengeRoutes } from '../challenges/routes.js';
import { cleanPhoto } from '../challenges/photo.js';
import { createChallengeStore } from '../challenges/store.js';

function pngChunk(type, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  const contents = Buffer.concat([Buffer.from(type), data]);
  header.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(contents));
  return Buffer.concat([header, contents, crc]);
}

function image({ extra = [], trailer = null, width = 1, pixels = [0, 84, 32, 10, 255] } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  let data = deflateSync(Buffer.from(pixels));
  if (trailer) data = Buffer.concat([data, Buffer.from(trailer)]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    ...extra, pngChunk('IDAT', data), pngChunk('IEND')
  ]);
}

async function fixture(t, { activityAlerts = false, withInbox = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-challenges-'));
  const users = new Map(['organizer', 'alice', 'bob', 'visitor', 'reviewer'].map(id => [id, { id, name: id, ...(id === 'reviewer' ? { admin: true } : {}) }]));
  const sessions = new Set(users.keys());
  const events = [];
  const sends = [];
  const workouts = new Map([['alice', { workouts: [{ id: 'alice-workout', d: '2026-07-31' }] }]]);
  let at = Date.parse('2026-08-01T02:40:00Z'), enabled = true, app, alerts;
  const json = (res, status, data, extra) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
    res.end(JSON.stringify(data));
  };
  const options = {
    dataDir: dir, json, now: () => at, on: () => enabled, userById: id => users.get(id), readState: id => workouts.get(id),
    ...(activityAlerts || withInbox ? { onSocialEvent: event => { events.push(event); alerts?.record(event); } } : {}),
    readSession: req => sessions.has(req.headers.authorization) && users.get(req.headers.authorization),
    requireAdmin(req, res) {
      const user = options.readSession(req);
      if (!user) { json(res, 401, { error: 'not signed in' }); return null; }
      if (!user.admin) { json(res, 403, { error: 'forbidden' }); return null; }
      return user;
    },
    readBody: async req => {
      let body = '';
      for await (const chunk of req) body += chunk;
      // Let one request test revocation just as its body arrives, before the mutation.
      if (req.headers['x-test-revoke']) sessions.delete(req.headers.authorization);
      return JSON.parse(body);
    }
  };
  const restart = () => {
    app?.stop();
    alerts?.stop();
    app = createChallengeRoutes(options);
    if (withInbox) alerts = createChallengeAlerts({ ...options, social: app.social, enabled: options.on,
      browserTarget: uid => `browser-${uid}`, sendPush: (uid, payload) => sends.push({ uid, payload }),
      onError(error) { assert.fail(error); } });
  };
  restart();
  const server = http.createServer(async (req, res) => {
    try {
      const key = `${req.method} ${new URL(req.url, 'http://localhost').pathname}`;
      const handle = app.routes[key] ?? alerts?.routes[key];
      if (!handle) return json(res, 404, { code: 'no-route' });
      await handle(req, res);
    } catch (error) { json(res, 500, { error: error.message }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    app.stop();
    alerts?.stop();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function call(route = '', { actor = 'organizer', body, method, headers } = {}) {
    const url = route.startsWith('/api/') ? route : `/api/challenges${route}`;
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: method || (body == null ? 'GET' : 'POST'),
      headers: { ...(actor ? { Authorization: actor } : {}), ...(body == null ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body == null ? {} : { body: JSON.stringify(body) })
    });
    const data = res.headers.get('content-type') === 'image/png' ? Buffer.from(await res.arrayBuffer()) : await res.json();
    return { status: res.status, data, headers: res.headers };
  }
  return { dir, call, restart, events, sends, tickAlerts: () => alerts.tick(), get social() { return app.social; }, setTime: iso => { at = Date.parse(iso); }, setWorkouts: (uid, value) => { workouts.set(uid, { workouts: value }); },
    setEnabled: v => { enabled = v; }, eraseUser: uid => {
    users.delete(uid); app.removeUser(uid);
  } };
}

const challenge = { title: 'Dois dias de treino', rules: 'Envie uma foto após cada treino.', startDate: '2026-07-31', endDate: '2026-08-01', timeZone: 'America/Sao_Paulo' };
const file = image().toString('base64');
const milestoneKind = 'collective-milestone';
const moderationRoute = '/api/admin/challenges/moderation';

async function create(call, definition = challenge) {
  const response = await call('', { body: definition });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const { challenge: { id }, invite: { code } } = response.data;
  return { id, code };
}

test('news publications and their authorization survive restart, unblocking and rejoining without reissuing', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { call, events } = f;
  const { id, code } = await create(call);
  const join = actor => call('/join', { actor, body: { code } });
  await join('alice');
  await join('bob');
  const submit = await call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: false } });
  assert.equal(submit.status, 201);
  const checkinId = submit.data.checkin.id;
  const share = shareWithGroup => call('/audience', {
    actor: 'alice', method: 'PATCH', body: { id, checkinId, shareWithGroup }
  });
  const audience = () => f.social.newsAudience({ challengeId: id, authorId: 'alice', checkinId });
  const people = viewerId => f.social.newsPeople({ challengeId: id, viewerId });
  const canSee = (viewerId, epoch) => f.social.canSee({ challengeId: id, viewerId, authorId: 'alice', checkinId, newsEpoch: epoch });
  const read = actor => call(`/checkin?id=${id}&checkinId=${checkinId}`, { actor });
  await call('/review', { body: { id, checkinId, status: 'approved' } });
  assert.deepEqual(events, []);
  assert.equal(audience(), null);
  assert.equal((await read('bob')).status, 404);
  assert.equal((await share(true)).status, 200);
  assert.deepEqual(events.map(event => event.kind), ['checkin-approved']);
  const first = audience();
  assert.deepEqual(first.members, [{ id: 'organizer', following: false }, { id: 'bob', following: false }]);
  assert.equal(canSee('bob', first.epoch), true);
  assert.equal(Object.hasOwn((await read('bob')).data.checkin, 'newsPublication'), false);

  const relationship = operation => call('/relationship', { actor: 'alice', body: { id, userId: 'bob', operation } });
  assert.equal((await relationship('block')).status, 200);
  assert.equal(people('bob').some(person => person.id === 'alice'), false);
  assert.equal(canSee('bob', first.epoch), false);
  f.restart();
  assert.equal((await relationship('unblock')).status, 200);
  assert.equal(canSee('bob', first.epoch), false);
  assert.equal((await read('bob')).status, 200);
  assert.equal(canSee('organizer', first.epoch), true);

  assert.equal((await call('/leave', { actor: 'bob', body: { id } })).status, 200);
  assert.equal((await join('bob')).status, 200);
  assert.equal(canSee('bob', first.epoch), false);
  assert.equal((await share(false)).status, 200);
  f.restart();
  assert.equal((await share(true)).status, 200);
  assert.equal((await read('bob')).status, 200);
  assert.equal(canSee('organizer', first.epoch), false);
  assert.equal(audience(), null);
  assert.equal(events.filter(event => event.kind === 'checkin-approved').length, 1, 'an empty following list did not erase the first publication');
});

test('legacy pending check-ins can publish news and ambiguous legacy publication history fails closed', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { id, code } = await create(f.call);
  await f.call('/join', { actor: 'alice', body: { code } });
  await f.call('/join', { actor: 'bob', body: { code } });
  const submit = async (actor, shareWithGroup) => {
    const response = await f.call('/checkin', { actor, body: { id, photo: file, shareWithGroup } });
    assert.equal(response.status, 201);
    return response.data.checkin.id;
  };
  const oldPrivate = await submit('alice', false);
  const oldPending = await submit('bob', true);
  const review = checkinId => f.call('/review', { body: { id, checkinId, status: 'approved' } });
  assert.equal((await review(oldPrivate)).status, 200);
  const state = path.join(f.dir, 'challenges/state.json');
  const saved = JSON.parse(fs.readFileSync(state));
  for (const checkin of saved.groups[0].checkins) delete checkin.newsPublication;
  fs.writeFileSync(state, JSON.stringify(saved));
  f.restart();
  assert.equal((await f.call('/audience', { method: 'PATCH', actor: 'alice', body: { id, checkinId: oldPrivate, shareWithGroup: true } })).status, 200);
  assert.deepEqual(f.events, []);
  assert.equal((await review(oldPending)).status, 200);
  assert.deepEqual(f.events.map(event => event.checkinId), [oldPending]);
});

test('a debut stays on the original public check-in through retries, reshares, removal and rejoining', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call, { ...challenge, endDate: '2026-08-04' });
  const join = actor => f.call('/join', { actor, body: { code } });
  for (const actor of ['alice', 'bob']) assert.equal((await join(actor)).status, 200);
  assert.equal((await f.call('/alerts/preference', { actor: 'bob', method: 'PATCH', body: { id, newsAudience: 'group' } })).status, 200);
  const submit = async shareWithGroup => {
    const response = await f.call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup, debut: true } });
    assert.equal(response.status, 201);
    assert.equal(response.data.checkin.debut, undefined);
    return response.data.checkin.id;
  };
  const review = checkinId => f.call('/review', { body: { id, checkinId, status: 'approved' } });
  const read = (actor, checkinId) => f.call(`/checkin?id=${id}&checkinId=${checkinId}`, { actor });
  const share = (checkinId, shareWithGroup) => f.call('/audience', {
    actor: 'alice', method: 'PATCH', body: { id, checkinId, shareWithGroup }
  });
  const weekly = () => f.call(`/weekly?id=${id}`, { actor: 'bob' }).then(response => response.data.checkins);
  const priorPrivate = await submit(false);
  assert.equal((await review(priorPrivate)).data.checkin.debut, undefined);
  assert.equal((await read('bob', priorPrivate)).status, 404);
  f.setTime('2026-08-01T16:00:00Z');
  const first = await submit(true);
  const approvals = await Promise.all([review(first), review(first)]);
  assert.deepEqual(approvals.map(row => row.data.checkin.debut), [true, true]);
  assert.equal((await read('bob', first)).data.checkin.debut, true);
  assert.deepEqual((await weekly()).map(row => [row.checkinId, row.debut]), [[first, true]]);
  assert.equal((await f.call(`/alerts?id=${id}`, { actor: 'bob' })).data.items.filter(row => row.checkinId === first).length, 1);

  assert.equal((await share(first, false)).data.checkin.debut, undefined);
  assert.equal((await read('alice', first)).data.checkin.debut, undefined);
  assert.equal((await read('organizer', first)).data.checkin.debut, undefined);
  assert.equal((await read('bob', first)).status, 404);
  assert.deepEqual(await weekly(), []);
  f.restart();
  assert.equal((await share(first, true)).data.checkin.debut, true);
  assert.equal((await share(priorPrivate, true)).data.checkin.debut, undefined, 'an earlier private workout did not qualify before sharing');
  assert.equal(f.events.filter(event => event.checkinId === first).length, 1);
  assert.equal((await f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'block' } })).status, 200);
  assert.deepEqual(await weekly(), []);
  assert.equal((await read('bob', first)).status, 404);
  assert.equal((await f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'unblock' } })).status, 200);

  assert.equal((await f.call('/withdraw', { actor: 'alice', body: { id, checkinId: first } })).status, 200);
  f.restart();
  f.setTime('2026-08-02T16:00:00Z');
  const second = await submit(true);
  assert.equal((await review(second)).data.checkin.debut, undefined);
  assert.equal((await weekly()).some(row => row.debut), false);
  assert.equal((await f.call('/leave', { actor: 'alice', body: { id } })).status, 200);
  assert.equal((await join('alice')).status, 200);
  f.setTime('2026-08-03T16:00:00Z');
  const third = await submit(true);
  assert.equal((await review(third)).data.checkin.debut, undefined);
  assert.equal((await f.call('/leave', { actor: 'alice', body: { id } })).status, 200);
  const state = path.join(f.dir, 'challenges/state.json');
  const history = () => JSON.parse(fs.readFileSync(state)).groups[0].firstSharedBy;
  assert.deepEqual(history(), [{ userId: 'alice', checkinId: first }]);
  f.eraseUser('alice');
  assert.deepEqual(history(), []);
});

test('first voluntary sharing after approval returns the debut from the saved publication', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { id, code } = await create(f.call);
  assert.equal((await f.call('/join', { actor: 'alice', body: { code } })).status, 200);
  const submitted = await f.call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: false } });
  const checkinId = submitted.data.checkin.id;
  assert.equal((await f.call('/review', { body: { id, checkinId, status: 'approved' } })).data.checkin.debut, undefined);
  const share = () => f.call('/audience', { actor: 'alice', method: 'PATCH', body: { id, checkinId, shareWithGroup: true } });
  assert.equal((await share()).data.checkin.debut, true);
  assert.equal((await share()).data.checkin.debut, true);
  assert.deepEqual(f.events.map(row => row.kind), ['checkin-approved']);
});

test('legacy debut history derives by publication epoch and preserves hidden and ambiguous originals without alerts', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { id, code } = await create(f.call);
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  const submit = async actor => (await f.call('/checkin', { actor, body: { id, photo: file, shareWithGroup: true } })).data.checkin.id;
  const olderUpload = await submit('alice');
  const ambiguous = await submit('bob');
  f.setTime('2026-08-01T16:00:00Z');
  const firstPublication = await submit('alice');
  const bobLater = await submit('bob');
  for (const checkinId of [firstPublication, olderUpload, ambiguous, bobLater]) {
    assert.equal((await f.call('/review', { body: { id, checkinId, status: 'approved' } })).status, 200);
  }
  const share = (actor, checkinId, shareWithGroup) => f.call('/audience', {
    actor, method: 'PATCH', body: { id, checkinId, shareWithGroup }
  });
  assert.equal((await share('alice', firstPublication, false)).status, 200);
  assert.equal((await share('bob', ambiguous, false)).status, 200);
  const state = path.join(f.dir, 'challenges/state.json');
  const saved = JSON.parse(fs.readFileSync(state));
  delete saved.groups[0].firstSharedBy;
  const legacy = saved.groups[0].checkins.find(checkin => checkin.id === ambiguous);
  delete legacy.newsPublishedAt;
  delete legacy.newsPublishedEpoch;
  fs.writeFileSync(state, JSON.stringify(saved));
  const emitted = f.events.length;
  f.restart();
  assert.equal((await f.call(`/weekly?id=${id}`)).data.checkins.some(row => row.debut), false);
  assert.equal(f.events.length, emitted);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(state)).groups[0], 'firstSharedBy'), false, 'reading does not write a migration or issue a notice');
  assert.equal((await share('alice', firstPublication, true)).data.checkin.debut, true);
  assert.equal((await share('bob', ambiguous, true)).data.checkin.debut, true);
  assert.equal(f.events.length, emitted);
  f.restart();
  const rows = (await f.call(`/weekly?id=${id}`)).data.checkins;
  assert.deepEqual(new Set(rows.filter(row => row.debut).map(row => row.checkinId)), new Set([firstPublication, ambiguous]));
});

test('the weekly recap uses the group week at publication, keeps private check-ins out and links late highlights', async t => {
  const f = await fixture(t);
  f.setTime('2026-11-01T17:00:00Z');
  const { id, code } = await create(f.call, { ...challenge, startDate: '2026-10-31', endDate: '2026-11-01',
    timeZone: 'America/Los_Angeles', collectiveGoalDays: 2 });
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  const recap = (actor, weekStart) => f.call(`/weekly?id=${id}${weekStart ? `&weekStart=${weekStart}` : ''}`, { actor });
  const submit = async (actor, shareWithGroup) => {
    const response = await f.call('/checkin', { actor, body: { id, photo: file, shareWithGroup, newsPublishedAt: 0 } });
    assert.equal(response.status, 201);
    return response.data.checkin.id;
  };
  const review = (checkinId, status = 'approved') => f.call('/review', {
    body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Revisão' } : {}) }
  });
  const ownPrivate = await submit('organizer', false);
  const sundayPublic = await submit('alice', true);
  const delayedPublic = await submit('bob', true);
  assert.deepEqual((await recap('organizer')).data.checkins, []);
  f.setTime('2026-11-02T07:30:00Z'); // Still Sunday, after the offset change in Los Angeles.
  assert.equal((await review(ownPrivate)).status, 200);
  assert.equal((await review(sundayPublic)).status, 200);
  const sunday = await recap('organizer');
  assert.equal(sunday.status, 200);
  assert.deepEqual(sunday.data, { weekStart: '2026-10-26', weekEnd: '2026-11-01', timeZone: 'America/Los_Angeles',
    previousWeekStart: null, nextWeekStart: null, previousCursor: null, nextCursor: null, checkins: [
      { checkinId: sundayPublic, user: { id: 'alice', name: 'alice' }, day: '2026-11-01', debut: true, myReaction: null }
    ], totalCheckins: 1, hasCollectiveMilestone: true });
  const push = f.social.weeklyContext({ challengeId: id, viewerId: 'bob', weekStart: '2026-10-26' });
  assert.deepEqual(push.candidates, [
    { kind: 'checkin-approved', actorId: 'alice', epoch: push.epoch, followedAtPublication: false },
    { kind: 'collective-milestone', epoch: push.epoch }
  ]);
  assert.equal((await recap(null)).status, 401);
  assert.equal((await recap('visitor')).status, 404);
  for (const invalid of ['2026-10-19', '2026-10-27', '2026-11-02', '2026-13-01']) {
    assert.equal((await recap('organizer', invalid)).data.code, 'challenge-week');
  }
  assert.equal((await review(ownPrivate, 'rejected')).status, 200);
  assert.equal((await recap('organizer')).data.hasCollectiveMilestone, false);
  assert.equal(f.social.weeklyContext({ challengeId: id, viewerId: 'bob' }).candidates.length, 1);

  f.setTime('2027-02-10T05:00:00Z');
  const february = await recap('organizer');
  assert.equal(february.data.previousWeekStart, '2026-10-26');
  assert.equal(february.data.totalCheckins, 0);
  assert.equal((await review(delayedPublic)).status, 200);
  assert.equal((await recap('alice', '2026-10-26')).data.nextWeekStart, '2027-02-08');
  assert.deepEqual((await recap('alice')).data.checkins, [
    { checkinId: delayedPublic, user: { id: 'bob', name: 'bob' }, day: '2027-02-09', debut: true, myReaction: null }
  ]);
  f.restart();
  const latePush = f.social.weeklyContext({ challengeId: id, viewerId: 'alice', weekStart: '2027-02-08' });
  assert.deepEqual(latePush.candidates, [{ kind: 'checkin-approved', actorId: 'bob', epoch: latePush.epoch, followedAtPublication: false }]);
  assert.equal(latePush.epoch > push.epoch, true);
  assert.equal((await recap('alice')).data.hasCollectiveMilestone, false, 'the same collective marker stays in its first week');
  assert.equal((await f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'block' } })).status, 200);
  assert.equal((await recap('alice', '2026-10-26')).data.nextWeekStart, null);
  assert.deepEqual((await recap('alice')).data.checkins, []);
  assert.deepEqual(f.social.weeklyContext({ challengeId: id, viewerId: 'alice' }).candidates, []);
  assert.equal((await f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'unblock' } })).status, 200);
  assert.equal((await recap('alice')).data.totalCheckins, 1);
  assert.deepEqual(f.social.weeklyContext({ challengeId: id, viewerId: 'alice' }).candidates, [], 'unblocking does not readmit existing news');
});

test('check-in alerts and weekly highlights expose the caller’s quick reaction only while eligible', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call);
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  assert.equal((await f.call('/alerts/preference', { actor: 'bob', method: 'PATCH', body: { id, newsAudience: 'group' } })).status, 200);
  const submitted = await f.call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: true } });
  assert.equal(submitted.status, 201);
  const checkinId = submitted.data.checkin.id;
  assert.equal((await f.call('/review', { body: { id, checkinId, status: 'approved' } })).status, 200);
  const weekly = actor => f.call(`/weekly?id=${id}`, { actor });
  const inbox = actor => f.call(`/alerts?id=${id}`, { actor });
  const highlight = async actor => (await weekly(actor)).data.checkins.find(row => row.checkinId === checkinId);
  const notice = async actor => (await inbox(actor)).data.items.find(row => row.checkinId === checkinId && row.kind === 'checkin-approved');
  assert.equal((await highlight('bob')).myReaction, null);
  assert.equal((await notice('bob')).myReaction, null);
  assert.equal(Object.hasOwn(await highlight('alice'), 'myReaction'), false);
  assert.equal((await weekly('visitor')).status, 404);
  assert.equal((await inbox('visitor')).status, 404);

  const quick = () => f.call('/reaction', { actor: 'bob', body: { id, checkinId, reaction: 'cheer', onlyIfAbsent: true } });
  const responses = await Promise.all([quick(), quick()]);
  assert.deepEqual(responses.map(response => response.data.social.myReaction), ['cheer', 'cheer']);
  assert.equal((await highlight('bob')).myReaction, 'cheer');
  assert.equal((await notice('bob')).myReaction, 'cheer');
  assert.equal((await highlight('organizer')).myReaction, null);
  assert.equal((await inbox('alice')).data.items.filter(row => row.kind === 'reaction' && row.checkinId === checkinId).length, 1);
  const feedEntry = await f.call(`/checkin?id=${id}&checkinId=${checkinId}`, { actor: 'bob' });
  assert.equal(feedEntry.data.checkin.social.myReaction, 'cheer');

  assert.equal((await f.call('/audience', { method: 'PATCH', actor: 'alice', body: { id, checkinId, shareWithGroup: false } })).status, 200);
  assert.equal(await highlight('bob'), undefined);
  assert.equal(await notice('bob'), undefined);
  assert.equal((await quick()).status, 404);
});

test('the achievement wall honors explicit publication, current membership and withdrawal in the real challenge routes', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call, { ...challenge, collectiveGoalDays: 2, individualGoalDays: 1 });
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  assert.equal((await f.call('/alerts/preference', { actor: 'bob', method: 'PATCH', body: { id, newsAudience: 'group' } })).status, 200);
  const submitted = await f.call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: false } });
  assert.equal((await f.call('/review', { body: { id, checkinId: submitted.data.checkin.id, status: 'approved' } })).status, 200);
  const earned = { id, achievement: 'individual-goal' };
  const wall = `/achievements?id=${id}`;
  const get = (actor, publicationId) => f.call(publicationId ? `${wall}&publicationId=${publicationId}` : wall, { actor });
  assert.equal((await f.call('/alerts/share', { actor: 'alice', body: earned })).status, 200);
  assert.deepEqual((await get('bob')).data.items, []);

  const publish = () => f.call('/achievements', { actor: 'alice', body: earned });
  const first = await publish();
  assert.equal(first.status, 200);
  const { id: publicationId } = first.data.item;
  assert.equal((await publish()).data.item.id, publicationId);
  const colleague = { id: publicationId, key: 'individual-goal', label: 'Meta individual atingida', author: { name: 'alice' }, mine: false };
  assert.deepEqual((await get('bob')).data.items, [colleague]);
  assert.deepEqual((await get('bob', publicationId)).data.item, colleague);
  assert.equal((await get('visitor', publicationId)).status, 404);

  const setBlock = operation => f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation } });
  assert.equal((await setBlock('block')).status, 200);
  assert.equal((await get('bob', publicationId)).status, 404);
  assert.equal((await setBlock('unblock')).status, 200);
  const withdraw = actor => f.call(`${wall}&publicationId=${publicationId}`, { actor, method: 'DELETE' });
  assert.equal((await withdraw('bob')).status, 404);
  assert.equal((await withdraw('alice')).status, 200);
  f.restart();
  assert.equal((await get('bob', publicationId)).status, 404);
  assert.deepEqual((await get('bob')).data.items, []);
  assert.equal((await f.call(`/alerts?id=${id}`, { actor: 'bob' })).data.items.some(row => row.kind === 'achievement'), false);
  assert.notEqual((await publish()).data.item.id, publicationId);
  assert.equal((await f.call(`/alerts?id=${id}`, { actor: 'bob' })).data.items.some(row => row.kind === 'achievement'), false);
});

test('an old mural notice cannot mark a newly earned publication after the author rejoins', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call, { ...challenge, endDate: '2026-08-10', collectiveGoalDays: 2, individualGoalDays: 1 });
  const join = actor => f.call('/join', { actor, body: { code } });
  for (const actor of ['alice', 'bob']) assert.equal((await join(actor)).status, 200);
  const preferences = (actor, options) => f.call('/alerts/preference', { actor, method: 'PATCH', body: { id, ...options } });
  assert.equal((await preferences('bob', { newsAudience: 'group', delivery: 'immediate', pushKinds: ['achievement'] })).status, 200);
  assert.equal((await preferences('organizer', { newsAudience: 'group' })).status, 200);
  const wall = publicationId => f.call(`/achievements?id=${id}&publicationId=${publicationId}`, { actor: 'bob' });
  const inbox = async (actor = 'bob') => (await f.call(`/alerts?id=${id}`, { actor })).data.items.filter(row => row.kind === 'achievement');
  const read = alertId => f.call('/alerts/read', { actor: 'bob', body: { id, alertId } });
  const earnAndPublish = async () => {
    const entry = await f.call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: false } });
    assert.equal(entry.status, 201);
    assert.equal((await f.call('/review', { body: { id, checkinId: entry.data.checkin.id, status: 'approved' } })).status, 200);
    const published = await f.call('/achievements', { actor: 'alice', body: { id, achievement: 'individual-goal' } });
    assert.equal(published.status, 200);
    return published.data.item.id;
  };

  const firstId = await earnAndPublish();
  const [oldNotice] = await inbox();
  assert.equal(oldNotice.achievementPublicationId, firstId);
  assert.equal(oldNotice.read, false);
  assert.equal((await inbox('organizer'))[0].id, oldNotice.id);
  const block = operation => f.call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation } });
  assert.equal((await block('block')).status, 200);
  assert.equal((await wall(firstId)).status, 404);
  assert.equal((await read(oldNotice.id)).status, 404);
  await f.tickAlerts();
  assert.deepEqual(f.sends, []);
  assert.equal((await block('unblock')).status, 200);
  assert.equal((await wall(firstId)).status, 200);
  assert.deepEqual(await inbox(), []);
  await f.tickAlerts();
  assert.deepEqual(f.sends, []);

  assert.equal((await f.call('/leave', { actor: 'alice', body: { id } })).status, 200);
  assert.equal((await wall(firstId)).status, 404);
  assert.equal((await read(oldNotice.id)).status, 404);
  assert.equal((await preferences('organizer', { newsAudience: 'interactions' })).status, 200);
  assert.equal((await join('alice')).status, 200);
  f.setTime('2026-08-01T23:10:00Z');
  const nextId = await earnAndPublish();
  assert.notEqual(nextId, firstId);
  f.restart();
  const [freshNotice] = await inbox();
  assert.equal(freshNotice.achievementPublicationId, nextId);
  assert.equal(freshNotice.read, false);
  assert.deepEqual(await inbox('organizer'), []);
  assert.equal((await wall(firstId)).status, 404);
  assert.equal((await wall(nextId)).status, 200);
  const staleStatus = (await read(oldNotice.id)).status;
  const unreadAfterClick = !(await inbox())[0].read;
  await f.tickAlerts();
  assert.deepEqual({ staleStatus, idReused: freshNotice.id === oldNotice.id, unreadAfterClick, recipients: f.sends.map(row => row.uid) },
    { staleStatus: 404, idReused: false, unreadAfterClick: true, recipients: ['bob'] });
});

test('weekly highlights page through all visible source publications independently of the inbox', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call, { ...challenge, endDate: '2026-10-20' });
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  f.setTime('2026-10-14T15:00:00Z');
  const latestPublication = Date.parse('2026-10-13T16:00:00Z');
  const state = path.join(f.dir, 'challenges/state.json');
  const saved = JSON.parse(fs.readFileSync(state));
  const [group] = saved.groups;
  group.newsEpoch += 151;
  group.checkins = Array.from({ length: 153 }, (_, index) => {
    const tracked = index < 151;
    return { id: Buffer.alloc(16, index).toString('base64url'), userId: index % 2 === 0 ? 'alice' : 'bob',
      day: tracked ? new Date(Date.parse('2026-07-31') + Math.floor(index / 2) * 86_400_000).toISOString().slice(0, 10) : '2026-10-12',
      status: 'approved', shareWithGroup: index !== 152, bytes: 70, createdAt: latestPublication + index,
      perceivedEffort: 5, workoutId: 'private-workout',
      ...(tracked ? { newsPublication: 'published', newsPublishedEpoch: index + 3, newsPublishedAt: latestPublication + Math.floor(index / 3) } : {}) };
  });
  fs.writeFileSync(state, JSON.stringify(saved));
  f.restart();
  const request = (actor, params = {}) => f.call(`/weekly?${new URLSearchParams({ id, ...params })}`, { actor });
  const recap = async (params = {}) => {
    const response = await request('organizer', params);
    assert.equal(response.status, 200);
    return response.data;
  };
  const ids = rows => rows.map(row => row.checkinId);
  const ordered = [...group.checkins.slice(0, 151).sort((a, b) =>
    b.newsPublishedAt - a.newsPublishedAt || (a.id > b.id ? -1 : 1)), group.checkins[151]];
  const asOrganizer = await recap();
  assert.equal(asOrganizer.totalCheckins, 152);
  assert.equal(asOrganizer.previousCursor, null);
  assert.match(asOrganizer.nextCursor, /^[A-Za-z0-9_-]{1,160}$/);
  const pages = [asOrganizer];
  while (pages.at(-1).nextCursor && pages.length < 17) {
    pages.push(await recap({ cursor: pages.at(-1).nextCursor }));
  }
  assert.equal(pages.length, 16);
  assert.equal(pages.at(-1).nextCursor, null);
  assert.equal(pages.every(page => page.totalCheckins === 152 && page.checkins.length <= 10), true);
  assert.deepEqual(ids(pages.flatMap(page => page.checkins)), ordered.map(checkin => checkin.id));
  assert.equal(pages.flatMap(page => page.checkins).every(row =>
    row.perceivedEffort === undefined && row.workoutId === undefined && row.createdAt === undefined && row.newsPublishedAt === undefined), true);
  let page = pages.at(-1);
  for (let i = pages.length - 2; i >= 0; i--) {
    assert.match(page.previousCursor, /^[A-Za-z0-9_-]{1,160}$/);
    page = await recap({ cursor: page.previousCursor });
    assert.deepEqual(page, pages[i]);
  }

  const cursor = asOrganizer.nextCursor;
  const other = await create(f.call, { ...challenge, endDate: '2026-10-20' });
  const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  const wrongDirection = Buffer.from(JSON.stringify(decoded.with(3, 'middle'))).toString('base64url');
  const wrongDay = Buffer.from(JSON.stringify(decoded.with(4, '2026-10-32'))).toString('base64url');
  for (const params of [{ cursor: '' }, { cursor: cursor + '=' }, { cursor: 'A'.repeat(161) }, { cursor: 'e30' },
    { cursor: wrongDirection }, { cursor: wrongDay }, { cursor, weekStart: '2026-10-05' }, { cursor, id: other.id }]) {
    const invalid = await request('organizer', params);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'challenge-weekly-cursor');
  }
  assert.equal((await f.call(`/weekly?id=${id}&cursor=${cursor}&cursor=${cursor}`)).data.code, 'challenge-weekly-cursor');
  assert.equal((await request('visitor', { cursor })).status, 404);
  assert.equal((await request(null, { cursor })).status, 401);
  assert.deepEqual((await f.call(`/alerts?id=${id}`)).data.items, []);
  assert.equal(f.social.weeklyContext({ challengeId: id, viewerId: 'organizer' }).candidates.length, 151, 'legacy sources are display only');

  assert.equal((await f.call('/relationship', { actor: 'alice', body: { id, userId: 'organizer', operation: 'block' } })).status, 200);
  const visible = await recap();
  assert.equal(visible.totalCheckins, 76);
  assert.equal(visible.checkins.every(item => item.user.id === 'bob'), true);
  assert.equal(f.social.weeklyContext({ challengeId: id, viewerId: 'organizer' }).candidates.length, 75);
  assert.equal(pages[1].checkins.at(-1).user.id, 'alice');
  const afterBlock = await recap({ cursor: pages[1].nextCursor });
  assert.deepEqual(ids(afterBlock.checkins), ordered.slice(20).filter(checkin => checkin.userId === 'bob').slice(0, 10).map(checkin => checkin.id));

  const anchor = visible.checkins.at(-1).checkinId;
  assert.equal((await f.call('/withdraw', { actor: 'bob', body: { id, checkinId: anchor } })).status, 200);
  const afterRemoval = await recap({ cursor: visible.nextCursor });
  assert.equal(afterRemoval.totalCheckins, 75);
  assert.deepEqual(ids(afterRemoval.checkins), ordered.filter(checkin => checkin.userId === 'bob').slice(10, 20).map(checkin => checkin.id));

  f.eraseUser('bob');
  const empty = await recap({ cursor: visible.nextCursor });
  assert.equal(empty.totalCheckins, 0);
  assert.deepEqual(empty.checkins, []);
  assert.equal(empty.previousCursor, null);
  assert.equal(empty.nextCursor, null);
  assert.deepEqual(f.social.weeklyContext({ challengeId: id, viewerId: 'organizer' }).candidates, []);
});

test('one approval records the publication and its collective milestone in the same week across midnight', async t => {
  const f = await fixture(t);
  const { id } = await create(f.call, { ...challenge, endDate: '2026-08-03', collectiveGoalDays: 1 });
  const submitted = await f.call('/checkin', { body: { id, photo: file, shareWithGroup: true } });
  assert.equal(submitted.status, 201);
  const crossed = Date.parse('2026-08-03T02:59:59.999Z'); // Sunday in São Paulo.
  const store = createChallengeStore(f.dir, () => crossed + 1); // Monday starts before committing the approval.
  const [group] = store.read();
  store.save({ ...group, checkins: [{ ...group.checkins[0], status: 'approved' }],
    collectiveMilestone: { createdAt: crossed, recipients: ['organizer'] } });
  f.restart();
  f.setTime('2026-08-03T03:00:01Z');
  const previous = await f.call(`/weekly?id=${id}&weekStart=2026-07-27`);
  assert.equal(previous.data.hasCollectiveMilestone, true);
  assert.deepEqual(previous.data.checkins.map(row => row.day), ['2026-08-02']);
  const current = await f.call(`/weekly?id=${id}`);
  assert.equal(current.data.hasCollectiveMilestone, false);
  assert.equal(current.data.totalCheckins, 0);
});

test('refollow only admits later news while retaining group-audience and public feed access', async t => {
  const f = await fixture(t, { withInbox: true });
  const { id, code } = await create(f.call);
  for (const actor of ['alice', 'bob']) assert.equal((await f.call('/join', { actor, body: { code } })).status, 200);
  const follow = operation => f.call('/relationship', { actor: 'alice', body: { id, userId: 'organizer', operation } });
  assert.equal((await follow('follow')).status, 200);
  assert.equal((await f.call('/alerts/preference', { actor: 'bob', method: 'PATCH', body: { id, newsAudience: 'group' } })).status, 200);
  const publish = async () => {
    const submitted = await f.call('/checkin', { body: { id, photo: file, shareWithGroup: true } });
    assert.equal(submitted.status, 201);
    const checkinId = submitted.data.checkin.id;
    assert.equal((await f.call('/review', { body: { id, checkinId, status: 'approved' } })).status, 200);
    return checkinId;
  };
  const notices = async actor => (await f.call(`/alerts?id=${id}`, { actor })).data.items.map(row => row.checkinId);
  const first = await publish();
  assert.deepEqual(await notices('alice'), [first]);
  assert.equal((await follow('unfollow')).status, 200);
  assert.deepEqual(await notices('alice'), []);
  assert.equal((await follow('follow')).status, 200);
  f.restart();
  assert.deepEqual(await notices('alice'), []);
  assert.deepEqual(await notices('bob'), [first]);
  assert.equal((await f.call(`/checkin?id=${id}&checkinId=${first}`, { actor: 'alice' })).status, 200);
  const beforeNew = f.social.weeklyContext({ challengeId: id, viewerId: 'alice' });
  assert.equal(beforeNew.candidates[0].followedAtPublication, false);
  f.setTime('2026-08-01T16:00:00Z');
  const second = await publish();
  assert.equal((await follow('follow')).status, 200, 'repeating the same follow does not change admission');
  assert.deepEqual(await notices('alice'), [second]);
  assert.deepEqual(await notices('bob'), [second, first]);
  assert.deepEqual(f.social.weeklyContext({ challengeId: id, viewerId: 'alice' }).candidates.map(c => c.followedAtPublication), [true, false]);
  const audience = shareWithGroup => f.call('/audience', { method: 'PATCH', body: { id, checkinId: second, shareWithGroup } });
  assert.equal((await audience(false)).status, 200);
  assert.equal((await audience(true)).status, 200);
  assert.deepEqual(await notices('alice'), []);
  assert.deepEqual(f.social.weeklyContext({ challengeId: id, viewerId: 'alice' }).candidates.map(c => c.followedAtPublication), [false]);
  assert.equal((await f.call(`/weekly?id=${id}`, { actor: 'alice' })).data.totalCheckins, 2, 'resharing only restores the original public entry');
});

test('replies notify only the parent author and use the comment push category and ancestral visibility', async t => {
  const f = await fixture(t, { withInbox: true });
  const { call, events, sends } = f;
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) assert.equal((await call('/join', { actor, body: { code } })).status, 200);
  const submitted = await call('/checkin', { body: { id, photo: file, shareWithGroup: true } });
  assert.equal(submitted.status, 201);
  const checkinId = submitted.data.checkin.id;
  assert.equal((await call('/review', { body: { id, checkinId, status: 'approved' } })).status, 200);

  const patch = body => call('/alerts/preference', { actor: 'alice', method: 'PATCH', body: { id, ...body } });
  const inbox = actor => call(`/alerts?id=${id}`, { actor });
  const send = (actor, requestId, parentId) => call('/comment', {
    actor, body: { id, checkinId, text: `Texto privado no aviso ${requestId}`, requestId, ...(parentId ? { parentId } : {}) }
  });
  assert.equal((await patch({ delivery: 'immediate', newsAudience: 'interactions', pushKinds: ['reaction'] })).status, 200);
  const top = await send('alice', 'first-root');
  assert.equal(top.status, 201);
  const parentId = top.data.comment.id;
  const reply = await send('bob', 'first-reply', parentId);
  assert.equal(reply.status, 201);
  assert.equal((await send('bob', 'first-reply', parentId)).status, 200);
  const replyId = reply.data.comment.id;
  assert.deepEqual(events.filter(event => event.kind === 'reply').map(({ createdAt, ...event }) => event), [{
    id: `reply:${replyId}`, kind: 'reply', challengeId: id, checkinId, actorId: 'bob', ownerId: 'alice', commentId: replyId, parentId
  }]);
  const alice = await inbox('alice');
  const firstNotice = alice.data.items[0];
  assert.deepEqual(firstNotice, { id: firstNotice.id, kind: 'reply', checkinId, actor: 'bob',
    read: false, createdAt: events.at(-1).createdAt, text: 'Respondeu ao seu comentário.' });
  assert.deepEqual((await inbox('organizer')).data.items.map(item => item.kind), ['comment']);
  assert.deepEqual((await inbox('bob')).data.items, []);
  assert.equal((await inbox('visitor')).status, 404);
  await f.tickAlerts();
  assert.equal(sends.length, 0, 'reply follows the opted-out comment category');
  await patch({ pushKinds: ['comment'] });
  await f.tickAlerts();
  assert.equal(sends.length, 0, 'old replies do not push after enabling the category');

  assert.equal((await send('bob', 'fresh-reply', parentId)).status, 201);
  await f.tickAlerts();
  assert.deepEqual(sends, [{ uid: 'alice', payload: { title: 'BudBoost', body: 'Você tem novidade em um desafio.',
    tag: `budboost-challenge-${id}`, challengeId: id } }]);
  const removeParent = commentId => call(`/comment?id=${id}&checkinId=${checkinId}&commentId=${commentId}`, { actor: 'alice', method: 'DELETE' });
  assert.equal((await removeParent(parentId)).status, 200);
  assert.deepEqual((await inbox('alice')).data.items, []);
  assert.equal((await call('/alerts/read', { actor: 'alice', body: { id, alertId: firstNotice.id } })).status, 404);

  f.setTime('2026-08-01T03:10:00Z');
  const second = await send('alice', 'next-root');
  assert.equal(second.status, 201);
  assert.equal((await send('bob', 'next-reply', second.data.comment.id)).status, 201);
  assert.equal((await call('/audience', { method: 'PATCH', body: { id, checkinId, shareWithGroup: false } })).status, 200);
  f.restart();
  await f.tickAlerts();
  assert.equal(sends.length, 1, 'privatizing the post invalidates replies queued before the next push');
  assert.deepEqual((await inbox('alice')).data.items, []);
});

test('a collective milestone counts a private member-day once and snapshots eligible members', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { call } = f;
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 2,
    collectiveMilestone: { recipients: ['visitor'] } });
  const join = actor => call('/join', { actor, body: { code } });
  const detail = actor => call(`/detail?id=${id}`, { actor }).then(response => response.data);
  const submit = async actor => {
    const response = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false } });
    assert.equal(response.status, 201);
    return response.data.checkin.id;
  };
  const review = (checkinId, status = 'approved') => call('/review', {
    body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Revisão do check-in' } : {}) }
  });
  const canSee = viewerId => f.social.canSeeCollectiveMilestone({ challengeId: id, viewerId });
  await join('alice');
  await join('bob');
  const first = await submit('organizer');
  const second = await submit('alice');
  assert.deepEqual(f.social.collectiveMilestones(), []);
  assert.equal((await review(first)).status, 200);
  assert.equal((await review(first)).status, 200);
  assert.deepEqual(f.social.collectiveMilestones(), []);

  assert.equal((await review(second)).status, 200);
  assert.deepEqual(f.events, [{ id: `${milestoneKind}:${id}`, kind: milestoneKind, challengeId: id,
    createdAt: Date.parse('2026-08-01T02:40:00Z') }]);
  const [saved] = f.social.collectiveMilestones(id);
  assert.deepEqual(saved, { challengeId: id, createdAt: f.events[0].createdAt, recipients: ['organizer', 'alice', 'bob'] });
  const bob = await detail('bob');
  assert.deepEqual(bob.collectiveProgress, { completedDays: 2, reached: true });
  assert.deepEqual(bob.checkins, []);
  assert.equal(Object.hasOwn(bob, 'collectiveMilestone'), false);
  assert.equal(Object.hasOwn(bob.challenge, 'collectiveMilestone'), false);
  assert.equal(canSee('bob'), true);
  assert.equal((await call(`/photo?id=${id}&checkinId=${second}`, { actor: 'bob' })).status, 404);

  await join('visitor');
  assert.equal(canSee('visitor'), false);
  assert.equal((await call('/leave', { actor: 'bob', body: { id } })).status, 200);
  assert.equal(canSee('bob'), false);
  await join('bob');
  assert.equal(canSee('bob'), false);

  assert.equal((await review(second, 'rejected')).status, 200);
  assert.equal(canSee('organizer'), false);
  f.restart();
  assert.equal((await review(second)).status, 200);
  assert.equal(canSee('organizer'), true);
  assert.equal(f.events.filter(event => event.kind === milestoneKind).length, 1);
  assert.deepEqual(f.social.collectiveMilestones(id), [{ ...saved, recipients: ['organizer', 'alice'] }]);
  f.eraseUser('alice');
  assert.equal(canSee('organizer'), false);
  assert.deepEqual(f.social.collectiveMilestones(id), [{ ...saved, recipients: ['organizer'] }]);
});

test('a legacy challenge already at its goal stays ineligible after scoring reversals', async t => {
  for (const lowering of ['review', 'withdrawal', 'leave', 'account removal']) {
    await t.test(lowering, async t => {
      const f = await fixture(t, { activityAlerts: true });
      const { call } = f;
      const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 1 });
      await call('/join', { actor: 'alice', body: { code } });
      await call('/join', { actor: 'bob', body: { code } });
      const submit = async actor => {
        const response = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false } });
        assert.equal(response.status, 201);
        return response.data.checkin.id;
      };
      const review = (checkinId, status = 'approved') => call('/review', {
        body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Revisão do check-in' } : {}) }
      });
      const alice = await submit('alice');
      assert.equal((await review(alice)).status, 200);
      const state = path.join(f.dir, 'challenges/state.json');
      const saved = JSON.parse(fs.readFileSync(state));
      delete saved.groups[0].collectiveMilestone;
      fs.writeFileSync(state, JSON.stringify(saved));
      f.events.length = 0;
      f.restart();

      const detail = () => call(`/detail?id=${id}`).then(response => response.data);
      assert.equal((await detail()).collectiveProgress.reached, true);
      assert.deepEqual(f.social.collectiveMilestones(id), []);
      if (lowering === 'review') assert.equal((await review(alice, 'rejected')).status, 200);
      if (lowering === 'withdrawal') assert.equal((await call('/withdraw', { actor: 'alice', body: { id, checkinId: alice } })).status, 200);
      if (lowering === 'leave') assert.equal((await call('/leave', { actor: 'alice', body: { id } })).status, 200);
      if (lowering === 'account removal') f.eraseUser('alice');
      assert.equal((await detail()).collectiveProgress.reached, false);
      f.restart();

      assert.equal((await review(await submit('bob'))).status, 200);
      assert.equal((await detail()).collectiveProgress.reached, true);
      assert.equal(f.events.some(event => event.kind === milestoneKind), false);
      assert.deepEqual(f.social.collectiveMilestones(id), []);
      assert.equal(JSON.parse(fs.readFileSync(state)).groups[0].collectiveMilestone, null);
    });
  }
});

test('a private invite previews rules, requires authentication, rotates and expires', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('', { actor: null })).status, 401);
  f.setEnabled(false);
  assert.equal((await f.call()).data.code, 'challenges-off');
  f.setEnabled(true);
  assert.equal((await f.call('', { body: { ...challenge, startDate: '2026-02-30' } })).status, 400);
  assert.equal((await f.call('', { body: { ...challenge, timeZone: 'Mars/Olympus' } })).status, 400);
  const { id, code } = await create(f.call);
  assert.deepEqual((await f.call('', { actor: 'visitor' })).data.challenges, []);
  assert.equal((await f.call(`/detail?id=${id}`, { actor: 'visitor' })).status, 404);
  const preview = await f.call('/preview', { actor: 'visitor', body: { code } });
  assert.equal(preview.data.challenge.rules, challenge.rules);
  assert.equal('members' in preview.data.challenge, false);
  assert.equal('invite' in preview.data.challenge, false);
  assert.equal((await f.call('/join', { actor: null, body: { code } })).status, 401);
  assert.equal((await f.call('/join', { actor: 'alice', body: { code } })).data.challenge.memberCount, 2);
  assert.equal((await f.call('/join', { actor: 'alice', body: { code } })).data.challenge.memberCount, 2);
  assert.equal((await f.call('/invite', { actor: 'alice', body: { id } })).status, 403);
  const rotated = (await f.call('/invite', { body: { id } })).data.invite.code;
  assert.notEqual(rotated, code);
  assert.equal((await f.call('/join', { actor: 'bob', body: { code } })).status, 404);
  const state = fs.readFileSync(path.join(f.dir, 'challenges/state.json'), 'utf8');
  assert.equal(state.includes(rotated), false);
  assert.match(state, /"hash":"[a-f0-9]{64}"/);
  f.setTime('2026-08-02T03:00:00Z');
  assert.equal((await f.call('/join', { actor: 'bob', body: { code: rotated } })).status, 404);
});

test('check-ins use the group day, record one approved point per day, and display shared ranks', async t => {
  const { call, setTime } = await fixture(t);
  const { id, code } = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  await call('/join', { actor: 'bob', body: { code } });
  const submit = (actor, more = {}) => call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false, ...more } });
  assert.equal((await submit('visitor')).status, 404);
  assert.equal((await submit('bob', { workoutId: 'alice-workout' })).data.code, 'challenge-workout');
  const two = await Promise.all([submit('alice', { workoutId: 'alice-workout' }), submit('alice')]);
  assert.deepEqual(two.map(res => res.status).sort(), [201, 409]);
  const a = two.find(res => res.status === 201).data.checkin;
  assert.equal(a.day, '2026-07-31');
  const b = (await submit('bob')).data.checkin;
  const emptyPage = (await call(`/detail?id=${id}&offset=30`, { actor: 'alice' })).data;
  assert.deepEqual(emptyPage.checkins, []);
  assert.equal(emptyPage.ownTodayStatus, 'pending');
  assert.equal((await call(`/detail?id=${id}`)).data.ownTodayStatus, null);
  const ranking = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data.ranking);
  assert.ok((await ranking('alice')).every(row => row.points === 0 && row.rank === 1));
  const review = checkinId => call('/review', { body: { id, checkinId, status: 'approved' } });
  assert.equal((await review(a.id)).status, 200);
  assert.equal((await review(b.id)).status, 200);
  assert.deepEqual((await ranking('alice')).map(row => [row.points, row.rank]), [[1, 1], [1, 1], [0, 3]]);
  setTime('2026-08-01T03:00:00Z');
  const next = (await submit('alice')).data.checkin;
  assert.equal(next.day, '2026-08-01');
  await review(next.id);
  assert.deepEqual((await ranking('bob')).map(row => [row.user.id, row.points, row.rank]), [['alice', 2, 1], ['bob', 1, 2], ['organizer', 0, 3]]);
  setTime('2026-08-02T03:00:00Z');
  assert.equal((await submit('bob')).data.code, 'challenge-ended');
});

test('personal calendar and aggregate stats use all approved member-days, independently of the private feed', async t => {
  const f = await fixture(t);
  const { call, restart, setTime, eraseUser } = f;
  const { id, code } = await create(call, { ...challenge, endDate: '2026-09-04' });
  for (const actor of ['alice', 'bob']) assert.equal((await call('/join', { actor, body: { code } })).status, 200);
  const detail = (actor, offset = 0) => call(`/detail?id=${id}&offset=${offset}`, { actor });
  const review = (checkinId, status = 'approved') => call('/review', {
    body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Envie outra foto.' } : {}) }
  });
  const submit = async actor => {
    const response = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false } });
    assert.equal(response.status, 201);
    return response.data.checkin;
  };

  const empty = (await detail('alice')).data;
  assert.deepEqual(empty.ownApprovedDays, []);
  assert.deepEqual(empty.groupStats, { approvedCheckins: 0, activeDays: 0, activeMembers: 0 });
  const firstDay = Date.parse('2026-07-31T00:00:00Z');
  const moveToDay = offset => {
    const utc = firstDay + offset * 86_400_000;
    // Submit at 23:00 in São Paulo on the calendar day, already tomorrow in UTC.
    setTime(new Date(utc + 26 * 3_600_000).toISOString());
    return new Date(utc).toISOString().slice(0, 10);
  };
  const days = [], aliceCheckins = [];
  for (let i = 0; i < 32; i++) {
    const local = moveToDay(i);
    days.push(local);
    const entry = await submit('alice');
    assert.equal(entry.day, local);
    aliceCheckins.push(entry.id);
    assert.equal((await review(entry.id)).status, 200);
    if (i === 0) assert.equal((await review((await submit('bob')).id)).status, 200);
  }
  const later = moveToDay(32);
  assert.equal((await review((await submit('alice')).id, 'rejected')).status, 200);
  const bob = await submit('bob');
  assert.equal((await review(bob.id)).status, 200);
  moveToDay(33);
  await submit('alice');
  restart();

  const first = (await detail('alice')).data;
  assert.equal(first.checkins.length, 30);
  assert.equal(first.nextOffset, 30);
  assert.equal(first.checkins.some(entry => entry.id === aliceCheckins[0]), false);
  assert.equal(first.ownTodayStatus, 'pending');
  const complete = { approvedCheckins: 34, activeDays: 33, activeMembers: 2 };
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'alice' }).achievements, ['days7', 'days15', 'days30']);
  for (const page of [first, (await detail('alice', first.nextOffset)).data, (await detail('alice', 300)).data]) {
    assert.deepEqual(page.ownApprovedDays, days);
    assert.deepEqual(page.ownApprovedActivity, days.map(day => ({ day, durationSeconds: null })));
    assert.deepEqual(page.groupStats, complete);
    assert.equal(page.ranking.find(row => row.user.id === 'alice').points, days.length);
  }
  const asBob = (await call(`/detail?id=${id}&userId=alice`, { actor: 'bob' })).data;
  assert.deepEqual(asBob.ownApprovedDays, [days[0], later]);
  assert.deepEqual(asBob.groupStats, complete);
  assert.equal(asBob.checkins.every(entry => entry.user.id === 'bob'), true);
  assert.equal((await call(`/photo?id=${id}&checkinId=${aliceCheckins[0]}`, { actor: 'bob' })).status, 404);
  assert.equal((await call(`/photo?id=${id}&checkinId=${bob.id}`, { actor: 'alice' })).status, 404);
  assert.deepEqual((await detail('organizer')).data.ownApprovedDays, []);
  assert.equal((await detail(null)).status, 401);
  const visitor = await detail('visitor');
  assert.equal(visitor.status, 404);
  assert.equal('groupStats' in visitor.data, false);

  assert.equal((await review(aliceCheckins[0], 'rejected')).status, 200);
  const reversed = (await detail('alice')).data;
  assert.deepEqual(reversed.ownApprovedDays, days.slice(1));
  assert.deepEqual(reversed.groupStats, { ...complete, approvedCheckins: 33 });
  assert.equal((await call('/withdraw', { actor: 'alice', body: { id, checkinId: aliceCheckins.at(-1) } })).status, 200);
  const withdrawn = (await detail('alice')).data;
  assert.deepEqual(withdrawn.ownApprovedDays, days.slice(1, -1));
  assert.deepEqual(withdrawn.groupStats, { approvedCheckins: 32, activeDays: 32, activeMembers: 2 });
  assert.equal((await call('/leave', { actor: 'bob', body: { id } })).status, 200);
  assert.equal((await detail('bob')).status, 404);
  assert.deepEqual((await detail('alice')).data.groupStats, { approvedCheckins: 30, activeDays: 30, activeMembers: 1 });
  eraseUser('alice');
  assert.deepEqual((await detail('organizer')).data.groupStats, empty.groupStats);
});

test('only the viewer gets elapsed time for an approved day linked to its own synced workout', async t => {
  const f = await fixture(t);
  const { call, setTime, setWorkouts, restart } = f;
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) assert.equal((await call('/join', { actor, body: { code } })).status, 200);
  const detail = (actor, offset = 0) => call(`/detail?id=${id}&offset=${offset}`, { actor }).then(res => res.data);
  const submit = actor => call('/checkin', { actor, body: { id, photo: file, shareWithGroup: true,
    workoutId: 'synced-workout', durationSeconds: 36_001 } });
  const review = (checkinId, status = 'approved') => call('/review', {
    body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Envie outra foto.' } : {}) }
  });
  const end = Date.parse('2026-08-01T02:30:00.500Z');
  const workout = { id: 'synced-workout', d: '2026-08-01', start: end - 1_800_500, end };

  assert.equal((await submit('alice')).data.code, 'challenge-workout');
  setWorkouts('alice', [workout]);
  assert.equal((await submit('bob')).data.code, 'challenge-workout');
  const response = await submit('alice');
  assert.equal(response.status, 201);
  const first = response.data.checkin;
  assert.equal(first.day, '2026-07-31');
  assert.deepEqual((await detail('alice')).ownApprovedActivity, []);
  assert.equal((await review(first.id)).status, 200);
  restart();
  assert.deepEqual((await detail('alice', 30)).ownApprovedActivity, [{ day: first.day, durationSeconds: 1800.5 }]);
  setWorkouts('alice', [{ ...workout, start: end - 36_000_000 }]);
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'alice' }).achievements, ['hours10']);
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'bob' }).achievements, []);
  setWorkouts('alice', [workout]);
  for (const actor of ['bob', 'organizer']) {
    const other = await detail(actor);
    assert.deepEqual(other.ownApprovedActivity, []);
    assert.equal(other.checkins[0].id, first.id);
    assert.equal('workoutId' in other.checkins[0], false);
    assert.equal('durationSeconds' in other.checkins[0], false);
    assert.equal(other.ranking.find(row => row.user.id === 'alice').points, 1);
  }

  setTime('2026-08-01T04:00:00Z');
  const movedEnd = Date.parse('2026-08-01T03:50:00Z');
  const moved = { ...workout, start: String(movedEnd - 600_000), end: String(movedEnd) };
  setWorkouts('alice', [moved]);
  assert.deepEqual((await detail('alice')).ownApprovedActivity, [{ day: first.day, durationSeconds: null }]);
  const next = await submit('alice');
  assert.equal(next.status, 201);
  assert.equal((await review(next.data.checkin.id)).status, 200);
  const qualified = [{ day: first.day, durationSeconds: null }, { day: '2026-08-01', durationSeconds: 600 }];
  assert.deepEqual((await detail('alice')).ownApprovedActivity, qualified);

  for (const start of [null, '', true, moved.end, String(movedEnd + 1), '-9000000000000000']) {
    setWorkouts('alice', [{ ...moved, start }]);
    assert.deepEqual((await detail('alice')).ownApprovedActivity, [qualified[0], { ...qualified[1], durationSeconds: null }]);
  }
  setWorkouts('alice', []);
  const deleted = await detail('alice');
  assert.deepEqual(deleted.ownApprovedDays, ['2026-07-31', '2026-08-01']);
  assert.deepEqual(deleted.ownApprovedActivity.map(row => row.durationSeconds), [null, null]);
  assert.deepEqual(deleted.groupStats, { approvedCheckins: 2, activeDays: 2, activeMembers: 1 });
  assert.equal((await review(next.data.checkin.id, 'rejected')).status, 200);
  assert.deepEqual((await detail('alice')).ownApprovedActivity, [qualified[0]]);
});

test('check-ins use the challenge day for both numeric and legacy text workout times', async t => {
  const { call, setTime, setWorkouts, restart } = await fixture(t);
  const { id, code } = await create(call);
  const actors = ['alice', 'bob'];
  for (const actor of actors) assert.equal((await call('/join', { actor, body: { code } })).status, 200);
  const submit = (actor, workoutId) => call('/checkin', { actor, body: { id, photo: file, shareWithGroup: true, workoutId } });
  const review = checkinId => call('/review', { body: { id, checkinId, status: 'approved' } });
  const detail = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data);
  const end = Date.parse('2026-08-01T02:30:00Z');
  const start = end - 600_000;
  const workout = { id: 'evening-workout', d: '2026-08-01', start, end };
  setWorkouts('alice', [workout]);
  setWorkouts('bob', [{ ...workout, start: String(start), end: String(end) },
    { id: 'legacy-date', d: '2026-08-01', end: false }]);

  for (const actor of actors) {
    const sameDay = await submit(actor, workout.id);
    assert.equal(sameDay.status, 201);
    assert.equal(sameDay.data.checkin.day, '2026-07-31');
    assert.equal((await review(sameDay.data.checkin.id)).status, 200);
  }

  setTime('2026-08-01T04:00:00Z');
  for (const actor of actors) {
    const followingDay = await submit(actor, workout.id);
    assert.equal(followingDay.status, 422);
    assert.equal(followingDay.data.code, 'challenge-workout');
  }
  const dateOnly = await submit('bob', 'legacy-date');
  assert.equal(dateOnly.status, 201);
  assert.equal((await review(dateOnly.data.checkin.id)).status, 200);

  restart();
  assert.deepEqual((await detail('alice')).ownApprovedActivity, [{ day: '2026-07-31', durationSeconds: 600 }]);
  assert.deepEqual((await detail('bob')).ownApprovedActivity, [
    { day: '2026-07-31', durationSeconds: 600 },
    { day: '2026-08-01', durationSeconds: null },
  ]);
});

test('check-in effort is optional and must be an integer between one and five', async t => {
  const { call, dir } = await fixture(t);
  const { id, code } = await create(call);
  assert.equal((await call('/join', { actor: 'alice', body: { code } })).status, 200);
  const body = { id, photo: file, shareWithGroup: false };
  const submit = (actor, perceivedEffort) => call('/checkin', { actor, body: { ...body, perceivedEffort } });
  for (const bad of [null, '3', 2.5, 0, 6, -1, true, [3], { effort: 3 }]) {
    const result = await submit('alice', bad);
    assert.equal(result.status, 400);
    assert.deepEqual(result.data, { code: 'challenge-perceived-effort',
      error: 'Informe um esforço percebido de 1 a 5, usando um número inteiro.' });
  }
  assert.deepEqual(createChallengeStore(dir).read()[0].checkins, []);
  for (const [actor, effort] of [['alice', 1], ['organizer', 5]]) {
    assert.equal((await submit(actor, effort)).status, 201);
  }
  assert.deepEqual(createChallengeStore(dir).read()[0].checkins.map(row => row.perceivedEffort), [1, 5]);
});

test('only the author sees effort on approved activity, including without a linked workout', async t => {
  const f = await fixture(t, { withInbox: true });
  const { call, restart, setTime, setWorkouts } = f;
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 2, individualGoalDays: 1 });
  for (const actor of ['alice', 'bob']) assert.equal((await call('/join', { actor, body: { code } })).status, 200);
  assert.equal((await call('/alerts/preference', { actor: 'bob', method: 'PATCH', body: { id, newsAudience: 'group' } })).status, 200);
  const detail = actor => call(`/detail?id=${id}&userId=alice`, { actor }).then(result => result.data);
  const submit = async (fields = {}) => {
    const response = await call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: true, ...fields } });
    assert.equal(response.status, 201);
    assert.equal(Object.hasOwn(response.data.checkin, 'perceivedEffort'), false);
    return response.data.checkin;
  };
  const review = async (checkinId, status = 'approved') => {
    const response = await call('/review', { body: { id, checkinId, status,
      ...(status === 'rejected' ? { reason: 'Envie outra foto.' } : {}) } });
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.data.checkin, 'perceivedEffort'), false);
  };
  const noEffort = data => assert.doesNotMatch(JSON.stringify(data), /"perceivedEffort"/);

  const first = await submit({ perceivedEffort: 4 });
  assert.deepEqual((await detail('alice')).ownApprovedActivity, []);
  restart();
  await review(first.id);
  restart();
  const own = await detail('alice');
  assert.deepEqual(own.ownApprovedActivity, [{ day: first.day, durationSeconds: null, perceivedEffort: 4 }]);
  assert.deepEqual(own.ownApprovedDays, [first.day]);
  for (const fields of [own.checkins, own.ranking, own.groupStats, own.individualProgress, f.events]) noEffort(fields);
  for (const actor of ['alice', 'bob', 'organizer']) {
    const selfOrPeer = await call(`/checkin?id=${id}&checkinId=${first.id}`, { actor });
    assert.equal(selfOrPeer.status, 200);
    noEffort(selfOrPeer.data);
  }
  for (const actor of ['bob', 'organizer']) {
    const other = await detail(actor);
    assert.deepEqual(other.ownApprovedActivity, []);
    assert.equal(other.checkins[0].id, first.id);
    assert.equal(other.ranking.find(row => row.user.id === 'alice').points, 1);
    noEffort(other);
  }
  const weekly = await call(`/weekly?id=${id}`, { actor: 'bob' });
  assert.equal(weekly.data.checkins[0].checkinId, first.id);
  noEffort(weekly.data);
  const alerts = await call(`/alerts?id=${id}`, { actor: 'bob' });
  assert.ok(alerts.data.items.some(row => row.checkinId === first.id));
  noEffort(alerts.data);
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'alice' }).achievements, ['individual-goal']);
  const published = await call('/achievements', { actor: 'alice', body: { id, achievement: 'individual-goal' } });
  assert.equal(published.status, 200);
  noEffort(published.data);
  noEffort((await call(`/achievements?id=${id}`, { actor: 'bob' })).data);

  await review(first.id, 'rejected');
  assert.deepEqual((await detail('alice')).ownApprovedActivity, []);
  const replacement = await submit();
  await review(replacement.id);
  const withoutEffort = { day: replacement.day, durationSeconds: null };
  assert.deepEqual((await detail('alice')).ownApprovedActivity, [withoutEffort]);

  setTime('2026-08-01T16:00:00Z');
  const end = Date.parse('2026-08-01T15:50:00Z');
  setWorkouts('alice', [{ id: 'workout-with-effort', start: end - 600_000, end }]);
  const second = await submit({ perceivedEffort: 2, shareWithGroup: false, workoutId: 'workout-with-effort' });
  await review(second.id);
  assert.deepEqual((await detail('alice')).ownApprovedActivity,
    [withoutEffort, { day: second.day, durationSeconds: 600, perceivedEffort: 2 }]);
  assert.equal((await call('/withdraw', { actor: 'alice', body: { id, checkinId: second.id } })).status, 200);
  restart();
  assert.deepEqual((await detail('alice')).ownApprovedActivity, [withoutEffort]);
});

test('a collective goal is optional and bounded by the inclusive duration and the participant limit', async t => {
  const { call, restart } = await fixture(t);
  const { limits } = (await call()).data;
  const maximum = 2 * limits.maxMembers;
  for (const collectiveGoalDays of [null, '2', 0, -1, 1.2, maximum + 1]) {
    const answer = await call('', { body: { ...challenge, collectiveGoalDays } });
    assert.equal(answer.status, 400);
    assert.equal(answer.data.code, 'challenge-collective-goal');
  }
  const older = await create(call);
  const maxed = await create(call, { ...challenge, collectiveGoalDays: maximum });
  restart();
  const oldDetail = (await call(`/detail?id=${older.id}`)).data;
  assert.equal('collectiveGoalDays' in oldDetail.challenge, false);
  assert.equal('collectiveProgress' in oldDetail, false);
  assert.equal('individualGoalDays' in oldDetail.challenge, false);
  assert.equal('individualProgress' in oldDetail, false);
  const newDetail = (await call(`/detail?id=${maxed.id}`)).data;
  assert.equal(newDetail.challenge.collectiveGoalDays, maximum);
  assert.equal('individualProgress' in newDetail, false);
  assert.deepEqual(newDetail.collectiveProgress, { completedDays: 0, reached: false });
});

test('a per-member goal requires a collective goal and fits both the inclusive period and the collective target', async t => {
  const { call } = await fixture(t);
  const invalid = [
    { individualGoalDays: 1 },
    ...[null, '1', 1.5, 0, -1, 3].map(individualGoalDays => ({ collectiveGoalDays: 10, individualGoalDays })),
    { collectiveGoalDays: 1, individualGoalDays: 2 },
    { startDate: '2026-08-01', collectiveGoalDays: 10, individualGoalDays: 2 },
  ];
  for (const proposed of invalid) {
    const result = await call('', { body: { ...challenge, ...proposed } });
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'challenge-individual-goal');
  }
  const result = await call('', { body: { ...challenge, collectiveGoalDays: 2, individualGoalDays: 2,
    individualProgress: { completedDays: 2, reached: true } } });
  assert.equal(result.status, 201);
  assert.equal(result.data.challenge.individualGoalDays, 2);
  assert.deepEqual((await call(`/detail?id=${result.data.challenge.id}`)).data.individualProgress, { completedDays: 0, reached: false });
});

test('only the organizer can edit or clear a collective challenge’s individual goal before the local end', async t => {
  const { call, restart, setTime } = await fixture(t);
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 2 });
  const solo = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  const edit = (individualGoalDays, actor = 'organizer', fields = {}) => call('/individual-goal', {
    method: 'PATCH', actor, body: { id, individualGoalDays, ...fields }
  });
  assert.equal((await edit(1, null)).status, 401);
  assert.equal((await edit(1, 'visitor')).status, 404);
  assert.equal((await edit(1, 'alice')).status, 403);
  assert.equal((await edit(1, 'organizer', { id: solo.id })).data.code, 'challenge-individual-goal');
  assert.equal((await edit(undefined)).status, 400);
  assert.equal((await edit(3)).status, 400);
  assert.equal((await edit(1, 'organizer', { collectiveGoalDays: 100, completedDays: 70 })).status, 400);

  const added = await edit(1);
  assert.equal(added.status, 200);
  assert.equal(added.data.challenge.individualGoalDays, 1);
  assert.equal(added.data.challenge.collectiveGoalDays, 2);
  assert.deepEqual((await call(`/detail?id=${id}`, { actor: 'alice' })).data.individualProgress, { completedDays: 0, reached: false });
  restart();
  const cleared = await edit(null);
  assert.equal(cleared.status, 200);
  assert.equal('individualGoalDays' in cleared.data.challenge, false);
  assert.equal('individualProgress' in (await call(`/detail?id=${id}`)).data, false);

  setTime('2026-08-02T02:59:59Z');
  assert.equal((await edit(2)).data.challenge.individualGoalDays, 2);
  setTime('2026-08-02T03:00:00Z');
  const after = await edit(1);
  assert.equal(after.status, 409);
  assert.equal(after.data.code, 'challenge-ended');
  assert.equal((await call(`/detail?id=${id}`)).data.challenge.individualGoalDays, 2);
});

test('collective progress counts approved local member-days up to the target and keeps the feed private', async t => {
  const { call, restart, setTime, eraseUser } = await fixture(t);
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 2, individualGoalDays: 2 });
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const detail = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data);
  const submit = actor => call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false, userId: 'organizer',
    day: '2026-08-02', status: 'approved', completedDays: 45 } });
  const review = (checkinId, status = 'approved') => call('/review', {
    body: { id, checkinId, status, ...(status === 'rejected' ? { reason: 'Sem registro da atividade.' } : {}) }
  });

  const a = (await submit('alice')).data.checkin;
  assert.equal(a.user.id, 'alice');
  assert.equal(a.day, '2026-07-31');
  assert.equal(a.status, 'pending');
  const rejected = (await submit('bob')).data.checkin;
  assert.equal((await submit('alice')).status, 409);
  assert.equal((await review(rejected.id, 'rejected')).status, 200);
  assert.deepEqual((await detail('alice')).collectiveProgress, { completedDays: 0, reached: false });
  assert.deepEqual((await detail('alice')).individualProgress, { completedDays: 0, reached: false });
  await review(a.id);
  assert.deepEqual((await detail('bob')).collectiveProgress, { completedDays: 1, reached: false });
  assert.deepEqual((await detail('bob')).individualProgress, { completedDays: 0, reached: false });
  assert.equal((await call(`/photo?id=${id}&checkinId=${a.id}`, { actor: 'bob' })).status, 404);

  const b = (await submit('bob')).data.checkin;
  assert.equal(a.day, b.day);
  await review(b.id);
  const asAlice = await detail('alice');
  assert.deepEqual(asAlice.collectiveProgress, { completedDays: 2, reached: true });
  assert.deepEqual(asAlice.checkins.map(checkin => checkin.user.id), ['alice']);
  assert.equal((await call(`/detail?id=${id}`, { actor: 'visitor' })).status, 404);
  const preview = (await call('/preview', { actor: 'visitor', body: { code } })).data;
  assert.equal(preview.challenge.collectiveGoalDays, 2);
  assert.equal(preview.challenge.individualGoalDays, 2);
  assert.equal('collectiveProgress' in preview, false);
  assert.equal('individualProgress' in preview, false);

  setTime('2026-08-01T03:00:00Z');
  const later = (await submit('alice')).data.checkin;
  await review(later.id);
  restart();
  assert.deepEqual((await detail('alice')).collectiveProgress, { completedDays: 2, reached: true });
  assert.deepEqual((await detail('alice')).individualProgress, { completedDays: 2, reached: true });
  const asBob = await detail('bob');
  assert.deepEqual(asBob.individualProgress, { completedDays: 1, reached: false });
  assert.deepEqual(asBob.ranking.map(row => row.points), [2, 1, 0]);
  const edited = await call('/individual-goal', { method: 'PATCH', body: { id, individualGoalDays: 1 } });
  assert.equal(edited.status, 200);
  const afterEdit = await detail('alice');
  assert.deepEqual(afterEdit.individualProgress, { completedDays: 1, reached: true });
  assert.deepEqual(afterEdit.ranking, asBob.ranking);
  assert.deepEqual(afterEdit.collectiveProgress, asBob.collectiveProgress);
  await call('/withdraw', { actor: 'alice', body: { id, checkinId: later.id } });
  await call('/leave', { actor: 'bob', body: { id } });
  assert.equal((await call(`/detail?id=${id}`, { actor: 'bob' })).status, 404);
  assert.deepEqual((await detail('alice')).collectiveProgress, { completedDays: 1, reached: false });
  await call('/withdraw', { actor: 'alice', body: { id, checkinId: a.id } });
  assert.deepEqual((await detail('alice')).individualProgress, { completedDays: 0, reached: false });
  assert.deepEqual((await detail('alice')).collectiveProgress, { completedDays: 0, reached: false });
  eraseUser('alice');
  assert.deepEqual((await detail('organizer')).collectiveProgress, { completedDays: 0, reached: false });
});

test('teams are optional, their rosters are private, and only the organizer can manage them', async t => {
  const { call, setTime } = await fixture(t);
  const { limits } = (await call()).data;
  for (const teamNames of [null, ['Coral'], ['Força', 'FORCA'], ['Coral', ' '], Array.from({ length: limits.maxTeams + 1 }, (_, i) => `Equipe ${i}`)]) {
    assert.equal((await call('', { body: { ...challenge, teamNames } })).status, 400);
  }
  const individual = await create(call);
  const old = (await call(`/detail?id=${individual.id}`)).data;
  assert.equal('teamCount' in old.challenge, false);
  assert.equal('teamRanking' in old, false);
  assert.equal('unassignedMembers' in old, false);
  const { id, code } = await create(call, { ...challenge, teamNames: ['Coral', 'Azul-marinho'] });
  const preview = (await call('/preview', { actor: 'visitor', body: { code } })).data;
  assert.equal(preview.challenge.teamCount, 2);
  assert.equal('teams' in preview.challenge, false);
  assert.equal('teamRanking' in preview, false);
  assert.equal('unassignedMembers' in preview, false);
  assert.equal((await call(`/detail?id=${id}`, { actor: 'visitor' })).status, 404);
  await call('/join', { actor: 'alice', body: { code } });
  const detail = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data);
  const board = await detail('alice');
  assert.deepEqual(board.teamRanking.map(row => [row.team.name, row.rank, row.points]), [['Coral', 1, 0], ['Azul-marinho', 1, 0]]);
  assert.deepEqual(board.unassignedMembers.map(member => member.id), ['organizer', 'alice']);
  const change = (operation, fields, actor = 'organizer') => call('/teams', { method: 'PATCH', actor, body: { id, operation, ...fields } });
  const coral = board.teamRanking[0].team.id;
  assert.equal((await change('create', { name: 'Laranja' }, null)).status, 401);
  assert.equal((await change('create', { name: 'Laranja' }, 'visitor')).status, 404);
  assert.equal((await change('assign', { teamId: coral, userId: 'alice' }, 'alice')).status, 403);
  assert.equal((await change('assign', { teamId: coral, userId: 'visitor' })).status, 404);
  assert.equal((await change('assign', { teamId: 'other-team', userId: 'alice' })).status, 404);
  assert.equal((await change('assign', { teamId: coral, userId: 'alice', points: 800 })).status, 400);
  assert.equal((await change('create', { id: individual.id, name: 'Laranja' })).data.code, 'challenge-teams-inactive');
  assert.equal((await change('remove', { teamId: coral })).data.code, 'challenge-team-in-use');
  assert.equal((await change('create', { name: 'Laranja' })).data.challenge.teamCount, 3);
  const orange = (await detail('organizer')).teamRanking.find(row => row.team.name === 'Laranja').team.id;
  assert.equal((await change('rename', { teamId: orange, name: ' coral ' })).status, 400);
  assert.equal((await change('rename', { teamId: orange, name: 'Laranja forte' })).status, 200);
  assert.equal((await change('assign', { teamId: orange, userId: 'alice' })).status, 200);
  assert.equal((await detail('alice')).teamRanking.find(row => row.team.id === orange).members[0].id, 'alice');
  assert.equal((await change('remove', { teamId: orange })).data.code, 'challenge-team-in-use');
  assert.equal((await change('assign', { teamId: null, userId: 'alice' })).status, 200);
  assert.equal((await change('remove', { teamId: orange })).data.challenge.teamCount, 2);
  for (let index = 2; index < limits.maxTeams; index++) assert.equal((await change('create', { name: `Equipe ${index}` })).status, 200);
  assert.equal((await change('create', { name: 'Excedente' })).data.code, 'challenge-team-limit');
  setTime('2026-08-02T03:00:00Z');
  assert.equal((await change('assign', { teamId: coral, userId: 'alice' })).data.code, 'challenge-ended');
});

test('each approved local day scores for the team at submission; reversals and departure recalculate without opening photos', async t => {
  const { call, restart, setTime, eraseUser } = await fixture(t);
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 8, teamNames: ['Coral', 'Azul-marinho', 'Reserva'] });
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const detail = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data);
  const team = name => detail('organizer').then(data => data.teamRanking.find(row => row.team.name === name).team.id);
  const [coral, blue] = await Promise.all([team('Coral'), team('Azul-marinho')]);
  const assign = (userId, teamId) => call('/teams', { method: 'PATCH', body: { id, operation: 'assign', userId, teamId } });
  const submit = (actor, teamId) => call('/checkin', { actor, body: { id, photo: file, shareWithGroup: false, teamId, points: 99 } });
  const review = (checkinId, status = 'approved') => call('/review', { body: { id, checkinId, status, reason: 'Não foi possível confirmar a atividade.' } });
  const scores = (actor = 'organizer') => detail(actor).then(data => data.teamRanking.map(row => [row.team.name, row.points, row.rank]));

  await assign('alice', coral);
  await assign('bob', blue);
  const a1 = (await submit('alice', blue)).data.checkin;
  const b1 = (await submit('bob')).data.checkin;
  const unassigned = (await submit('organizer', blue)).data.checkin;
  assert.equal(a1.day, '2026-07-31');
  assert.equal((await submit('alice')).status, 409);
  await assign('alice', blue);
  await assign('organizer', blue);
  for (const item of [a1, b1, unassigned]) assert.equal((await review(item.id)).status, 200);
  assert.deepEqual(await scores('alice'), [['Coral', 1, 1], ['Azul-marinho', 1, 1], ['Reserva', 0, 3]]);
  assert.equal((await detail('bob')).collectiveProgress.completedDays, 3);
  assert.equal((await call(`/photo?id=${id}&checkinId=${a1.id}`, { actor: 'bob' })).status, 404);
  assert.deepEqual((await detail('bob')).checkins.map(item => item.user.id), ['bob']);
  assert.equal((await call('/teams', { method: 'PATCH', body: { id, operation: 'remove', teamId: coral } })).data.code, 'challenge-team-in-use');

  setTime('2026-08-01T03:00:00Z');
  const a2 = (await submit('alice', coral)).data.checkin;
  assert.equal(a2.day, '2026-08-01');
  await review(a2.id);
  restart();
  assert.deepEqual(await scores('bob'), [['Azul-marinho', 2, 1], ['Coral', 1, 2], ['Reserva', 0, 3]]);
  await review(b1.id, 'rejected');
  assert.deepEqual(await scores(), [['Coral', 1, 1], ['Azul-marinho', 1, 1], ['Reserva', 0, 3]]);
  await review(b1.id);
  await call('/withdraw', { actor: 'alice', body: { id, checkinId: a2.id } });
  assert.deepEqual(await scores(), [['Coral', 1, 1], ['Azul-marinho', 1, 1], ['Reserva', 0, 3]]);
  await call('/leave', { actor: 'alice', body: { id } });
  assert.equal((await call(`/detail?id=${id}`, { actor: 'alice' })).status, 404);
  assert.deepEqual(await scores(), [['Azul-marinho', 1, 1], ['Coral', 0, 2], ['Reserva', 0, 2]]);
  eraseUser('bob');
  assert.deepEqual(await scores(), [['Coral', 0, 1], ['Azul-marinho', 0, 1], ['Reserva', 0, 1]]);
  assert.equal((await detail('organizer')).ranking[0].points, 1);
});

test('blocking hides each peer from team rosters without changing team ranks or points', async t => {
  const { call } = await fixture(t);
  const { id, code } = await create(call, { ...challenge, teamNames: ['Coral', 'Azul-marinho'] });
  const detail = async actor => {
    const response = await call(`/detail?id=${id}`, { actor });
    assert.equal(response.status, 200);
    return response.data;
  };
  const assign = (userId, teamId) => call('/teams', { method: 'PATCH', body: { id, operation: 'assign', userId, teamId } });
  const { teamRanking } = await detail('organizer');
  for (const [index, actor] of ['alice', 'bob'].entries()) {
    assert.equal((await call('/join', { actor, body: { code } })).status, 200);
    assert.equal((await assign(actor, teamRanking[index].team.id)).status, 200);
    const submission = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup: true } });
    assert.equal(submission.status, 201);
    const { checkin } = submission.data;
    assert.equal((await call('/review', { body: { id, checkinId: checkin.id, status: 'approved' } })).status, 200);
  }
  assert.equal((await assign('bob', null)).status, 200);
  assert.equal((await call('/relationship', { actor: 'alice', body: { id, userId: 'bob', operation: 'block' } })).status, 200);

  const [alice, bob, organizer] = await Promise.all(['alice', 'bob', 'organizer'].map(detail));
  assert.deepEqual(alice.unassignedMembers.map(row => row.id), ['organizer']);
  assert.deepEqual(bob.teamRanking[0].members, []);
  assert.deepEqual(alice.teamRanking[0].members, [{ id: 'alice', name: 'alice' }]);
  assert.deepEqual(bob.unassignedMembers.map(row => row.id), ['organizer', 'bob']);
  assert.deepEqual(organizer.teamRanking[0].members, [{ id: 'alice', name: 'alice' }]);
  assert.deepEqual(organizer.unassignedMembers.map(row => row.id), ['organizer', 'bob']);
  for (const board of [alice, bob, organizer]) {
    assert.deepEqual(board.teamRanking.map(row => [row.team.name, row.rank, row.points]), [['Coral', 1, 1], ['Azul-marinho', 1, 1]]);
    assert.deepEqual(board.groupStats, { approvedCheckins: 2, activeDays: 1, activeMembers: 2 });
  }
  assert.deepEqual(alice.ranking.map(row => row.user.id), ['alice', 'organizer']);
  assert.deepEqual(bob.ranking.map(row => row.user.id), ['bob', 'organizer']);
  assert.deepEqual(alice.checkins.map(row => row.user.id), ['alice']);
  assert.deepEqual(bob.checkins.map(row => row.user.id), ['bob']);
});

test('photo authorization follows explicit audience, approval, leave, withdrawal and account deletion', async t => {
  const { call, dir, restart, eraseUser } = await fixture(t);
  const { id, code } = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  await call('/join', { actor: 'bob', body: { code } });
  const dirty = image({ extra: [pngChunk('eXIf', Buffer.from('location data')), pngChunk('iTXt', Buffer.from('XMP data'))] });
  const submit = (actor, shareWithGroup) => call('/checkin', { actor, body: { id, photo: dirty.toString('base64'), shareWithGroup } });
  assert.equal((await submit('alice')).data.code, 'challenge-photo-audience');
  const a = (await submit('alice', true)).data.checkin;
  const b = (await submit('bob', false)).data.checkin;
  const photo = (actor, pic = a) => call(`/photo?id=${id}&checkinId=${pic.id}`, { actor });
  const getCheckins = actor => call(`/detail?id=${id}`, { actor }).then(res => res.data.checkins);
  const review = (checkinId, status, reason, actor = 'organizer') => call('/review', { actor, body: { id, checkinId, status, reason } });
  assert.equal((await photo(null)).status, 401);
  assert.equal((await photo('visitor')).status, 404);
  assert.equal((await photo('bob')).status, 404);
  assert.deepEqual((await getCheckins('bob')).map(row => row.id), [b.id]);
  assert.deepEqual((await photo('alice')).data, image());
  assert.deepEqual((await photo('organizer')).data, image());
  assert.equal((await photo('organizer')).headers.get('cache-control'), 'private, no-store');
  assert.equal((await photo('organizer')).headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await review(a.id, 'approved', null, 'bob')).status, 403);
  await review(a.id, 'approved');
  await review(b.id, 'approved');
  assert.equal((await photo('bob')).status, 200);
  assert.equal((await photo('alice', b)).status, 404);
  assert.equal((await photo('visitor')).status, 404);
  restart();
  assert.equal((await photo('bob')).status, 200);
  assert.equal((await review(a.id, 'rejected')).status, 400);
  await review(a.id, 'rejected', 'A foto precisa mostrar a atividade.');
  assert.equal((await photo('bob')).status, 404);
  assert.equal((await getCheckins('alice')).find(row => row.id === a.id).reason, 'A foto precisa mostrar a atividade.');
  const replacement = (await submit('alice', true)).data.checkin;
  assert.notEqual(replacement.id, a.id);
  assert.equal(fs.existsSync(path.join(dir, `challenges/photos/${a.id}.png`)), false);
  assert.equal((await call('/withdraw', { actor: 'bob', body: { id, checkinId: replacement.id } })).status, 404);
  assert.equal((await call('/withdraw', { actor: 'alice', body: { id, checkinId: replacement.id } })).status, 200);
  assert.equal((await photo('organizer', replacement)).status, 404);
  await call('/leave', { actor: 'bob', body: { id } });
  assert.equal((await photo('bob', b)).status, 404);
  assert.equal((await photo('organizer', b)).status, 404);
  const final = (await submit('alice', false)).data.checkin;
  eraseUser('alice');
  assert.equal((await photo('organizer', final)).status, 404);
  assert.equal(fs.readdirSync(path.join(dir, 'challenges/photos')).length, 0);
  eraseUser('organizer');
  assert.equal((await call('/preview', { actor: 'visitor', body: { code } })).status, 404);
});

test('shared approvals alone allow reactions and comments, and revoking sharing removes the thread', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { call, events } = f;
  const { id, code } = await create(call, { ...challenge, collectiveGoalDays: 2, individualGoalDays: 1 });
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const submit = (actor, shareWithGroup) => call('/checkin', { actor, body: { id, photo: file, shareWithGroup } }).then(res => res.data.checkin);
  const a = await submit('alice', true);
  const b = await submit('bob', false);
  const reaction = (actor, checkinId, reaction) => call('/reaction', { actor, body: { id, checkinId, reaction } });
  const comment = (actor, checkinId, text, requestId) => call('/comment', { actor, body: { id, checkinId, text, requestId } });
  const comments = (actor, checkinId) => call(`/comments?id=${id}&checkinId=${checkinId}`, { actor });
  const review = checkinId => call('/review', { body: { id, checkinId, status: 'approved' } });
  const audience = (actor, shareWithGroup) => call('/audience', { method: 'PATCH', actor, body: { id, checkinId: a.id, shareWithGroup } });
  assert.equal((await call(`/detail?id=${id}`, { actor: 'bob' })).data.activityAlerts, true);
  assert.equal((await audience('alice', false)).status, 200);
  assert.equal((await audience('alice', true)).status, 200);
  assert.deepEqual(events, []);
  assert.equal((await reaction('bob', a.id, 'like')).status, 404);
  assert.equal((await comment('alice', a.id, 'Oi')).status, 404);
  assert.equal((await review(b.id)).status, 200);
  assert.equal((await reaction('bob', b.id, 'cheer')).status, 404);
  assert.deepEqual(events, []);
  assert.equal((await review(a.id)).status, 200);
  assert.equal((await review(a.id)).status, 200);
  assert.deepEqual(events.map(event => event.kind), ['checkin-approved', milestoneKind]);
  assert.deepEqual({ ...events[0], createdAt: 0 }, { id: `checkin:${a.id}`, kind: 'checkin-approved', challengeId: id,
    checkinId: a.id, actorId: 'alice', ownerId: 'alice', createdAt: 0 });
  assert.equal((await reaction(null, a.id, 'like')).status, 401);
  assert.equal((await reaction('visitor', a.id, 'like')).status, 404);
  assert.equal((await comment('bob', b.id, 'É privado.')).status, 404);
  assert.equal((await reaction('bob', a.id, 'not-a-reaction')).status, 400);
  const first = await reaction('bob', a.id, 'cheer');
  assert.deepEqual(first.data.social, { reactionCounts: { like: 0, cheer: 1, together: 0 }, myReaction: 'cheer', commentCount: 0 });
  assert.deepEqual((await reaction('bob', a.id, 'cheer')).data, first.data);
  assert.equal(events.filter(event => event.kind === 'reaction').length, 1);
  assert.equal((await reaction('bob', a.id, 'together')).data.social.reactionCounts.cheer, 0);
  const [firstReaction, updatedReaction] = events.filter(event => event.kind === 'reaction');
  assert.equal(firstReaction.id, updatedReaction.id);
  assert.equal(firstReaction.actorId, 'bob');
  assert.equal(firstReaction.ownerId, 'alice');
  const allowed = { challengeId: id, viewerId: 'alice', authorId: 'bob', checkinId: a.id };
  assert.equal(f.social.canSee({ ...allowed, reactionUserId: 'bob' }), true);
  assert.equal((await reaction('bob', a.id, null)).data.social.myReaction, null);
  assert.equal(f.social.canSee({ ...allowed, reactionUserId: 'bob' }), false);

  assert.equal((await comment('bob', a.id, 'x'.repeat(281))).status, 400);
  assert.equal((await comment('bob', a.id, 'Olá', '/curto')).status, 400);
  const post = await comment('bob', a.id, 'Bora!\u202e', 'client-retry-01');
  assert.equal(post.status, 201);
  const c = post.data.comment;
  assert.equal(c.text, 'Bora!');
  assert.equal((await comment('bob', a.id, 'Bora!', 'client-retry-01')).data.comment.id, c.id);
  assert.equal((await comment('bob', a.id, 'Outro texto.', 'client-retry-01')).status, 409);
  assert.equal(events.filter(row => row.kind === 'comment').length, 1);
  assert.equal('text' in events.at(-1), false);
  assert.equal(f.social.canSee({ ...allowed, commentId: c.id }), true);
  assert.equal((await comments('visitor', a.id)).status, 404);
  assert.deepEqual((await comments('alice', a.id)).data.comments, [c]);
  const leaveComment = actor => call(`/comment?id=${id}&checkinId=${a.id}&commentId=${c.id}`, { actor, method: 'DELETE' });
  assert.equal((await leaveComment('alice')).status, 200);
  assert.deepEqual((await comments('alice', a.id)).data.comments, [c]);
  assert.equal((await leaveComment('bob')).status, 200);
  assert.equal((await leaveComment('bob')).status, 200);
  assert.equal((await comment('bob', a.id, 'Bora!', 'client-retry-01')).status, 409);
  assert.equal(f.social.canSee({ ...allowed, commentId: c.id }), false);

  await reaction('bob', a.id, 'like');
  const retry = await comment('bob', a.id, 'Mais um.', 'client-retry-02');
  assert.equal(retry.status, 201);
  assert.equal((await audience('bob', false)).status, 404);
  assert.equal((await audience('alice', false)).data.checkin.social, undefined);
  assert.equal((await comments('alice', a.id)).status, 404);
  assert.equal((await call(`/checkin?id=${id}&checkinId=${a.id}`, { actor: 'bob' })).status, 404);
  assert.equal((await call(`/photo?id=${id}&checkinId=${a.id}`, { actor: 'organizer' })).status, 200);
  assert.equal(f.social.canSee({ ...allowed, commentId: retry.data.comment.id }), false);
  f.restart();
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'alice' }).achievements, ['individual-goal', 'collective-goal']);
  assert.deepEqual(f.social.context({ challengeId: id, viewerId: 'alice', includeAchievements: false }).achievements, []);
  assert.equal(f.social.context({ challengeId: id, viewerId: 'visitor' }), null);
  assert.deepEqual((await audience('alice', true)).data.checkin.social, { reactionCounts: { like: 0, cheer: 0, together: 0 }, myReaction: null, commentCount: 0 });
  assert.equal((await comment('bob', a.id, 'Mais um.', 'client-retry-02')).status, 409);
  assert.equal((await call(`/detail?id=${id}`, { actor: 'alice' })).data.groupStats.approvedCheckins, 2);
});

test('the organization can dismiss reports or hide reported comments and photos without exposing the reporter', async t => {
  const { call, restart } = await fixture(t);
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const { data: { checkin } } = await call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: true } });
  const checkinId = checkin.id;
  const body = { id, checkinId };
  const report = (actor, reason, commentId) => call('/report', { actor, body: { ...body, reason, commentId } });
  const queue = actor => call(`/reports?id=${id}`, { actor });
  const resolve = (reportId, action, actor = 'organizer') => call('/moderate', { actor, body: { id, reportId, action } });
  assert.equal((await report('alice', 'privacy')).status, 404);
  await call('/review', { body: { ...body, status: 'approved' } });
  const comment = await call('/comment', { actor: 'alice', body: { ...body, text: 'Uma fala para denunciar.', requestId: 'moderation-1' } });
  const commentId = comment.data.comment.id;
  assert.equal((await report('bob', 'unknown', commentId)).status, 400);
  assert.equal((await report('visitor', 'abuse', commentId)).status, 404);
  assert.equal((await report('bob', 'abuse', 'elsewhere')).status, 404);
  assert.equal((await report('bob', 'abuse', commentId)).status, 200);
  assert.equal((await report('bob', 'abuse', commentId)).status, 200);
  assert.equal((await queue('bob')).status, 403);
  assert.equal((await queue('visitor')).status, 404);
  const items = (await queue('organizer')).data.reports;
  assert.equal(items.length, 1);
  assert.equal(items[0].commentId, commentId);
  assert.equal(items[0].author.id, 'alice');
  assert.equal(items[0].reason, 'abuse');
  assert.equal(JSON.stringify(items).includes('bob'), false);
  assert.equal((await resolve(items[0].id, 'hide', 'alice')).status, 403);
  assert.equal((await resolve(items[0].id, 'dismiss')).status, 200);
  assert.equal((await resolve(items[0].id, 'dismiss')).status, 200);
  assert.equal((await report('bob', 'spam', commentId)).status, 200);
  assert.deepEqual((await queue('organizer')).data.reports, []);
  assert.equal((await call(`/comments?id=${id}&checkinId=${checkinId}`, { actor: 'bob' })).data.comments.length, 1);
  assert.equal((await report('organizer', 'abuse', commentId)).status, 200);
  const active = (await queue('organizer')).data.reports;
  assert.equal(active.length, 1);
  assert.equal((await resolve(active[0].id, 'hide')).status, 200);
  assert.deepEqual((await call(`/comments?id=${id}&checkinId=${checkinId}`, { actor: 'bob' })).data.comments, []);
  assert.deepEqual((await queue('organizer')).data.reports, []);
  assert.equal((await call('/comment', { actor: 'alice', body: { ...body, text: 'Uma fala para denunciar.', requestId: 'moderation-1' } })).status, 409);
  assert.equal((await call(`/photo?id=${id}&checkinId=${checkinId}`, { actor: 'bob' })).status, 200);
  assert.equal((await call('/reaction', { actor: 'bob', body: { ...body, reaction: 'like' } })).status, 200);
  assert.equal((await report('bob', 'privacy')).status, 200);
  const publishedReport = (await queue('organizer')).data.reports[0];
  assert.equal(publishedReport.commentId, undefined);
  assert.equal((await resolve(publishedReport.id, 'hide')).status, 200);
  restart();
  assert.equal((await call(`/photo?id=${id}&checkinId=${checkinId}`, { actor: 'bob' })).status, 404);
  assert.equal((await call(`/comments?id=${id}&checkinId=${checkinId}`, { actor: 'alice' })).status, 404);
  const own = await call(`/checkin?id=${id}&checkinId=${checkinId}`, { actor: 'alice' });
  assert.equal(own.data.checkin.audienceLocked, true);
  assert.equal(own.data.checkin.shareWithGroup, false);
  assert.equal('social' in own.data.checkin, false);
  assert.equal((await call('/audience', { method: 'PATCH', actor: 'alice', body: { ...body, shareWithGroup: true } })).data.code, 'challenge-audience-locked');
  assert.equal((await call(`/detail?id=${id}`, { actor: 'bob' })).data.ranking.find(row => row.user.id === 'alice').points, 1);
});

test('central reports protect reporter identity and disclose photos only from pending public check-ins', async t => {
  const { call, restart } = await fixture(t);
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const submit = async (actor, shareWithGroup) => {
    const response = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup } });
    assert.equal(response.status, 201);
    const checkinId = response.data.checkin.id;
    assert.equal((await call('/review', { body: { id, checkinId, status: 'approved' } })).status, 200);
    return checkinId;
  };
  const sharedId = await submit('organizer', true);
  const privateId = await submit('alice', false);
  const otherId = await submit('bob', true);
  const report = (actor, fields) => call('/report', { actor, body: { id, reason: 'explicit', ...fields } });
  const queue = (actor = 'reviewer') => call(moderationRoute, { actor });
  const photo = (caseId, actor = 'reviewer') => call(`${moderationRoute}/photo?challengeId=${id}&id=${caseId}`, { actor });
  const act = (caseId, action, actor = 'reviewer') => call(moderationRoute, { actor, body: { id: caseId, challengeId: id, action } });
  assert.equal((await report('bob', { checkinId: privateId, toTeam: true })).status, 404);
  assert.equal((await report('visitor', { checkinId: sharedId, toTeam: true })).status, 404);
  assert.equal((await report('alice', { targetUserId: 'visitor' })).status, 404);
  assert.equal((await report('alice', { targetUserId: 'alice' })).status, 404);
  assert.equal((await report('alice', { checkinId: otherId })).data.destination, 'organizer');
  const comment = await call('/comment', { body: { id, checkinId: otherId, text: 'Rascunho do organizador' } });
  assert.equal((await report('alice', { checkinId: otherId, commentId: comment.data.comment.id })).data.destination, 'team');
  assert.equal((await report('alice', { checkinId: sharedId })).data.destination, 'team');
  assert.equal((await report('alice', { checkinId: sharedId, toTeam: true })).status, 200);
  assert.equal((await call('/relationship', { actor: 'alice', body: { id, userId: 'organizer', operation: 'block' } })).status, 200);
  assert.equal((await report('alice', { targetUserId: 'organizer' })).data.destination, 'team');
  restart();

  const local = await call(`/reports?id=${id}`);
  assert.deepEqual(local.data.reports.map(row => row.checkinId), [otherId]);
  assert.equal((await queue(null)).status, 401);
  assert.equal((await queue('organizer')).status, 403);
  const central = (await queue()).data.items;
  assert.equal(central.length, 3);
  assert.deepEqual(central.map(row => row.kind).sort(), ['checkin', 'comment', 'member']);
  assert.equal(JSON.stringify(central).includes('alice'), false);
  const picture = central.find(row => row.kind === 'checkin');
  const message = central.find(row => row.kind === 'comment');
  assert.equal(message.text, 'Rascunho do organizador');
  assert.equal(picture.canViewPhoto, true);
  assert.equal(picture.photoBytes, (await photo(picture.id)).data.length);
  assert.equal((await photo(privateId)).status, 404);
  assert.equal((await photo(message.id)).status, 404);
  assert.equal((await photo(picture.id, 'organizer')).status, 403);
  assert.equal((await act(picture.id, 'hide', 'organizer')).status, 403);
  assert.equal((await call('/moderate', { body: { id, reportId: picture.id, action: 'hide' } })).status, 404);
  assert.equal((await act(message.id, 'hide')).status, 200);
  assert.equal((await act(picture.id, 'hide')).status, 200);
  assert.equal((await act(picture.id, 'hide')).status, 200);
  assert.equal((await photo(picture.id)).status, 404);
  assert.equal((await call(`/photo?id=${id}&checkinId=${sharedId}`, { actor: 'bob' })).status, 404);
  assert.equal((await call(`/photo?id=${id}&checkinId=${sharedId}`)).status, 200);
  assert.equal((await call('/audience', { method: 'PATCH', body: { id, checkinId: sharedId, shareWithGroup: true } })).data.code, 'challenge-audience-locked');
  const member = central.find(row => row.kind === 'member');
  assert.equal((await act(member.id, 'hide')).data.code, 'challenge-moderation-action');
  assert.equal((await act(member.id, 'dismiss')).status, 200);
  assert.deepEqual((await queue()).data, { items: [], nextOffset: null });
});

test('triage keeps comments and alerts private until a reviewer approves once and purges rejected text', async t => {
  const { call, dir, restart, eraseUser, events } = await fixture(t, { activityAlerts: true });
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const { data: { checkin } } = await call('/checkin', { body: { id, photo: file, shareWithGroup: true } });
  const identity = { id, checkinId: checkin.id };
  await call('/review', { body: { ...identity, status: 'approved' } });
  const post = (actor, text, requestId, parentId) => call('/comment', { actor, body: { ...identity, text, requestId, parentId } });
  const read = actor => call(`/comments?id=${id}&checkinId=${checkin.id}`, { actor });
  const queue = () => call(moderationRoute, { actor: 'reviewer' }).then(result => result.data.items);
  const act = (caseId, action) => call(moderationRoute, { actor: 'reviewer', body: { id: caseId, challengeId: id, action } });
  const screeningText = 'Me manda um nude.';
  const pending = await Promise.all([post('alice', screeningText, 'stage-fixture'), post('alice', screeningText, 'stage-fixture')]);
  for (const result of pending) {
    assert.equal(result.status, 202);
    assert.deepEqual(result.data, { moderation: 'pending' });
  }
  assert.equal((await post('alice', 'Outro texto.', 'stage-fixture')).status, 409);
  assert.deepEqual((await read('alice')).data.comments, []);
  assert.deepEqual((await read('organizer')).data.comments, []);
  assert.equal(events.filter(row => row.kind === 'comment').length, 0);
  restart();
  const [first] = await queue();
  assert.equal(first.kind, 'screened-comment');
  assert.equal(first.reason, 'explicit');
  assert.equal(first.text, screeningText);
  assert.equal('canViewPhoto' in first, false);
  assert.equal((await act(first.id, 'approve')).status, 200);
  restart();
  assert.equal((await act(first.id, 'approve')).status, 200);
  const retry = await post('alice', screeningText, 'stage-fixture');
  assert.equal(retry.status, 200);
  assert.equal(retry.data.comment.id, first.id);
  assert.equal((await read('bob')).data.comments.length, 1);
  assert.equal(events.filter(row => row.kind === 'comment').length, 1);

  const rejectedText = 'Contato: fixture@example.invalid';
  assert.equal((await post('bob', rejectedText, 'dismiss-fixture')).status, 202);
  const [second] = await queue();
  assert.equal((await act(second.id, 'dismiss')).status, 200);
  assert.equal((await post('bob', rejectedText, 'dismiss-fixture')).status, 409);
  assert.equal(fs.readFileSync(path.join(dir, 'challenges', 'state.json'), 'utf8').includes(rejectedText), false);

  const parent = await post('alice', 'Hoje tem treino.', 'root-fixture');
  assert.equal((await post('bob', rejectedText, 'pending-reply', parent.data.comment.id)).status, 202);
  const [reply] = await queue();
  await call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'block' } });
  assert.equal((await act(reply.id, 'approve')).status, 404);
  await call('/relationship', { actor: 'bob', body: { id, userId: 'alice', operation: 'unblock' } });
  assert.deepEqual(await queue(), []);
  assert.equal((await post('bob', rejectedText, 'pending-reply', parent.data.comment.id)).status, 409);
  assert.equal((await post('bob', rejectedText, 'to-delete-fixture')).status, 202);
  eraseUser('bob');
  assert.deepEqual(await queue(), []);
  assert.equal(fs.readFileSync(path.join(dir, 'challenges', 'state.json'), 'utf8').includes(rejectedText), false);
});

test('legacy reports about the organizer reach the central queue after restart', async t => {
  const { call, dir, restart } = await fixture(t);
  const { id, code } = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  const { data: { checkin } } = await call('/checkin', { body: { id, photo: file, shareWithGroup: true } });
  await call('/review', { body: { id, checkinId: checkin.id, status: 'approved' } });
  const stateFile = path.join(dir, 'challenges', 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const reportId = 'L'.repeat(22);
  state.groups[0].checkins[0].reports = [{ id: reportId, userId: 'alice', reason: 'privacy', reportedAt: Date.now() }];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  restart();
  assert.deepEqual((await call(`/reports?id=${id}`)).data.reports, []);
  assert.equal((await call('/moderate', { body: { id, reportId, action: 'dismiss' } })).status, 404);
  const get = () => call(moderationRoute, { actor: 'reviewer' }).then(result => result.data.items);
  assert.equal((await get())[0].id, reportId);
  restart();
  assert.equal((await get())[0].id, reportId);
  assert.equal((await call(moderationRoute, { actor: 'reviewer', body: { challengeId: id, id: reportId, action: 'dismiss' } })).status, 200);
  restart();
  assert.deepEqual(await get(), []);
});

test('reports have their own rate budget, and oversized social request bodies are rejected', async t => {
  const { call } = await fixture(t);
  const { id, code } = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  await call('/join', { actor: 'bob', body: { code } });
  const { data: { checkin } } = await call('/checkin', { actor: 'bob', body: { id, photo: file, shareWithGroup: true } });
  const body = { id, checkinId: checkin.id };
  await call('/review', { body: { ...body, status: 'approved' } });
  const tooLarge = await call('/comment', { actor: 'alice', body: { ...body, text: 'x'.repeat(5000) } });
  assert.equal(tooLarge.status, 413);
  for (let i = 0; i < 10; i++) {
    assert.equal((await call('/report', { actor: 'alice', body: { ...body, reason: 'privacy' } })).status, 200);
  }
  const limited = await call('/report', { actor: 'alice', body: { ...body, reason: 'privacy' } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await call('/report', { actor: 'bob', body: { ...body, reason: 'privacy' } })).status, 200);
  assert.equal((await call('/reaction', { actor: 'alice', body: { ...body, reaction: 'like' } })).status, 200);
  assert.equal((await call(`/reports?id=${id}`)).data.reports.length, 2);
});

test('blocking the organizer keeps existing reports actionable with a redacted queue', async t => {
  const { call } = await fixture(t);
  const { id, code } = await create(call);
  for (const actor of ['alice', 'bob']) await call('/join', { actor, body: { code } });
  const { data: { checkin } } = await call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: true } });
  const body = { id, checkinId: checkin.id };
  await call('/review', { body: { ...body, status: 'approved' } });
  const reply = await call('/comment', { actor: 'bob', body: { ...body, text: 'Texto oculto após bloqueio.' } });
  const commentId = reply.data.comment.id;
  assert.equal((await call('/report', { actor: 'alice', body: { ...body, commentId, reason: 'abuse' } })).status, 200);
  assert.equal((await call('/report', { actor: 'bob', body: { ...body, reason: 'privacy' } })).status, 200);
  const block = actor => call('/relationship', { actor, body: { id, userId: 'organizer', operation: 'block' } });
  const queue = () => call(`/reports?id=${id}`).then(response => response.data.reports);
  assert.equal((await block('bob')).status, 200);
  const first = await queue();
  assert.equal(first.length, 2);
  assert.equal(first.find(row => !row.commentId).author.id, 'alice');
  assert.equal(first.find(row => row.commentId).restricted, true);
  assert.equal((await block('alice')).status, 200);
  const redacted = await queue();
  assert.equal(redacted.length, 2);
  for (const row of redacted) {
    assert.deepEqual(row.author, { id: '', name: 'Participante' });
    assert.equal(row.restricted, true);
    assert.equal('day' in row || 'comment' in row || 'reporterId' in row, false);
  }
  assert.equal((await call(`/checkin?id=${id}&checkinId=${checkin.id}`)).status, 404);
  assert.equal((await call(`/photo?id=${id}&checkinId=${checkin.id}`)).status, 404);
  assert.deepEqual((await call(`/detail?id=${id}`)).data.checkins, []);
  for (const report of [redacted.find(row => row.commentId === commentId), redacted.find(row => !row.commentId)]) {
    assert.equal((await call('/moderate', { body: { id, reportId: report.id, action: 'hide' } })).status, 200);
  }
  assert.equal((await call(`/photo?id=${id}&checkinId=${checkin.id}`, { actor: 'bob' })).status, 404);
  assert.deepEqual(await queue(), []);
});

test('following and blocking are challenge-scoped, bilateral and revoked on exit or deletion', async t => {
  const f = await fixture(t, { activityAlerts: true });
  const { call, events, eraseUser } = f;
  const { id, code } = await create(call);
  const second = await create(call);
  for (const actor of ['alice', 'bob']) {
    await call('/join', { actor, body: { code } });
    await call('/join', { actor, body: { code: second.code } });
  }
  const submit = async (id, actor) => {
    const result = await call('/checkin', { actor, body: { id, photo: file, shareWithGroup: true } });
    assert.equal(result.status, 201);
    assert.equal((await call('/review', { body: { id, checkinId: result.data.checkin.id, status: 'approved' } })).status, 200);
    return result.data.checkin.id;
  };
  const [a, b, third, other] = [await submit(id, 'alice'), await submit(id, 'bob'), await submit(id, 'organizer'), await submit(second.id, 'bob')];
  const relationship = (actor, userId, operation, groupId = id) => call('/relationship', { actor, body: { id: groupId, userId, operation } });
  const detail = (actor, following = false, groupId = id) => call(`/detail?id=${groupId}&feed=${following ? 'following' : 'all'}`, { actor });
  const single = (actor, checkinId, groupId = id) => call(`/checkin?id=${groupId}&checkinId=${checkinId}`, { actor });
  const photo = (actor, checkinId, groupId = id) => call(`/photo?id=${groupId}&checkinId=${checkinId}`, { actor });
  const comments = (actor, checkinId) => call(`/comments?id=${id}&checkinId=${checkinId}`, { actor });
  const reply = await call('/comment', { actor: 'bob', body: { id, checkinId: third, text: 'Coragem!', requestId: 'thread-third' } });
  const commentId = reply.data.comment.id;
  await call('/reaction', { actor: 'bob', body: { id, checkinId: third, reaction: 'cheer' } });

  assert.equal((await relationship('alice', 'visitor', 'follow')).status, 404);
  assert.equal((await relationship('visitor', 'alice', 'block')).status, 404);
  assert.equal((await relationship('alice', 'alice', 'block')).status, 400);
  assert.deepEqual((await relationship('alice', 'bob', 'follow')).data.relationships, { following: ['bob'], blocked: [] });
  assert.deepEqual((await relationship('alice', 'bob', 'follow')).data.relationships, { following: ['bob'], blocked: [] });
  assert.deepEqual((await detail('alice', true)).data.checkins.map(row => row.id), [b]);
  assert.deepEqual((await detail('bob')).data.relationships, { following: [], blocked: [] });
  assert.deepEqual(f.social.audience({ challengeId: id, authorId: 'bob', followingOnly: true }), ['alice']);
  await relationship('bob', 'alice', 'follow');
  await relationship('alice', 'bob', 'follow', second.id);
  assert.deepEqual((await detail('alice', true, second.id)).data.checkins.map(row => row.id), [other]);
  assert.deepEqual((await relationship('alice', 'bob', 'block')).data.relationships, { following: [], blocked: ['bob'], blockedMembers: [{ id: 'bob', name: 'bob' }] });
  f.restart();
  assert.deepEqual((await detail('bob')).data.relationships, { following: [], blocked: [] });
  assert.deepEqual((await detail('alice', true)).data.checkins, []);
  assert.equal((await detail('alice')).data.ranking.some(row => row.user.id === 'bob'), false);
  assert.equal((await detail('bob')).data.ranking.some(row => row.user.id === 'alice'), false);
  assert.deepEqual((await detail('bob')).data.groupStats, { approvedCheckins: 3, activeDays: 1, activeMembers: 3 });
  assert.equal((await detail('bob')).data.checkins.some(row => row.id === a), false);
  assert.equal((await photo('bob', a)).status, 404);
  assert.equal((await single('alice', b)).status, 404);
  assert.equal((await photo('alice', other, second.id)).status, 200);
  assert.deepEqual((await comments('alice', third)).data.comments, []);
  assert.equal((await single('alice', third)).data.checkin.social.reactionCounts.cheer, 0);
  assert.equal((await single('organizer', third)).data.checkin.social.reactionCounts.cheer, 1);
  assert.equal((await comments('organizer', third)).data.comments[0].id, commentId);
  assert.equal(f.social.canSee({ challengeId: id, viewerId: 'alice', authorId: 'bob', checkinId: third, commentId }), false);
  assert.equal(f.social.audience({ challengeId: id, authorId: 'bob' }).includes('alice'), false);
  assert.equal((await relationship('bob', 'alice', 'follow')).status, 404);
  assert.deepEqual((await relationship('bob', 'alice', 'block')).data.relationships, { following: [], blocked: ['alice'], blockedMembers: [{ id: 'alice', name: 'alice' }] });
  await relationship('alice', 'bob', 'unblock');
  assert.equal((await single('alice', b)).status, 404);
  await relationship('bob', 'alice', 'unblock');
  assert.equal((await single('alice', b)).status, 200);
  assert.deepEqual((await detail('alice', true)).data.checkins, []);
  assert.deepEqual((await detail('bob', true)).data.checkins, []);
  await relationship('alice', 'bob', 'follow');
  await relationship('bob', 'alice', 'follow');
  assert.equal((await call('/leave', { actor: 'bob', body: { id } })).status, 200);
  assert.equal(events.at(-1).kind, 'membership-removed');
  assert.equal(events.at(-1).actorId, 'bob');
  assert.equal((await single('bob', third)).status, 404);
  assert.equal((await single('alice', b)).status, 404);
  assert.deepEqual((await detail('alice')).data.relationships, { following: [], blocked: [] });
  assert.equal(f.social.context({ challengeId: id, viewerId: 'bob' }), null);
  assert.equal((await call('/join', { actor: 'bob', body: { code } })).status, 200);
  assert.deepEqual((await detail('bob')).data.relationships, { following: [], blocked: [] });
  assert.deepEqual((await comments('bob', third)).data.comments, []);
  assert.equal((await single('organizer', third)).data.checkin.social.reactionCounts.cheer, 0);
  assert.equal((await detail('alice', true, second.id)).data.checkins[0].id, other);
  assert.equal((await call(`?id=${id}`, { method: 'DELETE' })).status, 200);
  assert.equal(events.at(-1).kind, 'challenge-removed');
  assert.equal(f.social.context({ challengeId: id, viewerId: 'alice' }), null);
  eraseUser('bob');
  assert.equal(events.at(-1).kind, 'membership-removed');
  assert.equal(events.at(-1).challengeId, second.id);
  eraseUser('organizer');
  assert.equal(events.at(-1).kind, 'challenge-removed');
  assert.equal(events.at(-1).challengeId, second.id);
});

test('revoked sessions cannot use an upload already in flight', async t => {
  const { call } = await fixture(t);
  const { id, code } = await create(call);
  await call('/join', { actor: 'alice', body: { code } });
  const response = await call('/checkin', { actor: 'alice', body: { id, photo: file, shareWithGroup: false }, headers: { 'X-Test-Revoke': '1' } });
  assert.equal(response.status, 401);
  assert.equal((await call(`/detail?id=${id}`)).data.checkins.length, 0);
});

test('a missing state file fails closed without deleting photos needed for recovery', async t => {
  const { call, restart, dir } = await fixture(t);
  const { id } = await create(call);
  const upload = await call('/checkin', { body: { id, photo: file, shareWithGroup: false } });
  const state = path.join(dir, 'challenges/state.json');
  const storedPhoto = path.join(dir, `challenges/photos/${upload.data.checkin.id}.png`);
  const photo = `/photo?id=${id}&checkinId=${upload.data.checkin.id}`;
  fs.renameSync(state, `${state}.backup`);
  restart();
  assert.equal((await call(photo)).status, 503);
  assert.equal(fs.existsSync(storedPhoto), true);
  fs.renameSync(`${state}.backup`, state);
  restart();
  assert.equal((await call(photo)).status, 200);
});

test('a collective milestone with an invalid audience fails closed on reload', async t => {
  const { call, restart, dir } = await fixture(t, { activityAlerts: true });
  const { id } = await create(call, { ...challenge, collectiveGoalDays: 1 });
  const statePath = path.join(dir, 'challenges/state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.groups[0].collectiveMilestone = { createdAt: Date.now(), recipients: ['visitor'] };
  fs.writeFileSync(statePath, JSON.stringify(state));
  restart();
  const response = await call(`/detail?id=${id}`);
  assert.equal(response.status, 503);
  assert.equal(response.data.code, 'challenge-storage');
});

test('PNG rebuilding drops metadata and deflate trailers while bounding dimensions and decompression', () => {
  const raw = image({ extra: [pngChunk('eXIf', Buffer.from('GPS')), pngChunk('pHYs', Buffer.alloc(9))], trailer: 'camera-XMP' });
  assert.deepEqual(cleanPhoto(raw.toString('base64')), image());
  assert.throws(() => cleanPhoto(image({ width: 1025 }).toString('base64')), error => error.code === 'photo-size');
  assert.throws(() => cleanPhoto(image({ pixels: new Array(4096).fill(0) }).toString('base64')), error => error.code === 'photo-format');
  assert.throws(() => cleanPhoto(image({ extra: [pngChunk('acTL', Buffer.alloc(8))] }).toString('base64')), error => error.code === 'photo-format');
  assert.throws(() => cleanPhoto(Buffer.concat([image(), Buffer.from('<html>')]).toString('base64')), error => error.code === 'photo-format');
});
