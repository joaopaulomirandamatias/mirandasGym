import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { createChallengeRoutes } from '../challenges/routes.js';
import { cleanPhoto } from '../challenges/photo.js';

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

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-challenges-'));
  const users = new Map(['organizer', 'alice', 'bob', 'visitor'].map(id => [id, { id, name: id }]));
  const sessions = new Set(users.keys());
  const workouts = new Map([['alice', { workouts: [{ id: 'alice-workout', d: '2026-07-31' }] }]]);
  let at = Date.parse('2026-08-01T02:40:00Z'), enabled = true, app;
  const json = (res, status, data, extra) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
    res.end(JSON.stringify(data));
  };
  const options = {
    dataDir: dir, json, now: () => at, on: () => enabled, userById: id => users.get(id), readState: id => workouts.get(id),
    readSession: req => sessions.has(req.headers.authorization) && users.get(req.headers.authorization),
    readBody: async req => {
      let body = '';
      for await (const chunk of req) body += chunk;
      // Let one request test revocation just as its body arrives, before the mutation.
      if (req.headers['x-test-revoke']) sessions.delete(req.headers.authorization);
      return JSON.parse(body);
    }
  };
  const restart = () => { app?.stop(); app = createChallengeRoutes(options); };
  restart();
  const server = http.createServer(async (req, res) => {
    try {
      const handle = app.routes[`${req.method} ${new URL(req.url, 'http://localhost').pathname}`];
      if (!handle) return json(res, 404, { code: 'no-route' });
      await handle(req, res);
    } catch (error) { json(res, 500, { error: error.message }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    app.stop();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function call(route = '', { actor = 'organizer', body, method, headers } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/challenges${route}`, {
      method: method || (body == null ? 'GET' : 'POST'),
      headers: { ...(actor ? { Authorization: actor } : {}), ...(body == null ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body == null ? {} : { body: JSON.stringify(body) })
    });
    const data = res.headers.get('content-type') === 'image/png' ? Buffer.from(await res.arrayBuffer()) : await res.json();
    return { status: res.status, data, headers: res.headers };
  }
  return { dir, call, restart, setTime: iso => { at = Date.parse(iso); }, setWorkouts: (uid, value) => { workouts.set(uid, { workouts: value }); },
    setEnabled: v => { enabled = v; }, eraseUser: uid => {
    users.delete(uid); app.removeUser(uid);
  } };
}

const challenge = { title: 'Dois dias de treino', rules: 'Envie uma foto após cada treino.', startDate: '2026-07-31', endDate: '2026-08-01', timeZone: 'America/Sao_Paulo' };
const file = image().toString('base64');

async function create(call, definition = challenge) {
  const response = await call('', { body: definition });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const { challenge: { id }, invite: { code } } = response.data;
  return { id, code };
}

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
  const { call, restart, setTime, eraseUser } = await fixture(t);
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
  const { call, setTime, setWorkouts, restart } = await fixture(t);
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

test('PNG rebuilding drops metadata and deflate trailers while bounding dimensions and decompression', () => {
  const raw = image({ extra: [pngChunk('eXIf', Buffer.from('GPS')), pngChunk('pHYs', Buffer.alloc(9))], trailer: 'camera-XMP' });
  assert.deepEqual(cleanPhoto(raw.toString('base64')), image());
  assert.throws(() => cleanPhoto(image({ width: 1025 }).toString('base64')), error => error.code === 'photo-size');
  assert.throws(() => cleanPhoto(image({ pixels: new Array(4096).fill(0) }).toString('base64')), error => error.code === 'photo-format');
  assert.throws(() => cleanPhoto(image({ extra: [pngChunk('acTL', Buffer.alloc(8))] }).toString('base64')), error => error.code === 'photo-format');
  assert.throws(() => cleanPhoto(Buffer.concat([image(), Buffer.from('<html>')]).toString('base64')), error => error.code === 'photo-format');
});
