/* The trainer dashboard end to end against the real server.js in a child process: a trainer
   connects, the member shares, the trainer reads the list and the detail (only what was shared),
   assigns a routine that lands in the member's own document through the sync stamps, suggests a
   weigh-in the member takes, comments, the member undoes, the gym lead looks, the member
   disconnects and the trainer gets 403. Then the gym join code and the "stay privately" offer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import * as M from './media-samples.mjs';
import { addDays, project, summarize, weekOf } from '../trainers/projections.js';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const mint = (uid, at = Date.now()) => {
  const payload = `${uid}:${at + 86400000}:0`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};
const USERS = [
  { id: 'u_admin', name: 'Adam', admin: true, owner: true },
  { id: 'u_marco', name: 'Marco' },
  { id: 'u_lena', name: 'Lena' },
  { id: 'u_lea', name: 'Lea' },
  { id: 'u_tim', name: 'Tim' },
];
const today = new Date().toISOString().slice(0, 10);
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function start(t, env = {}, lea = {}, clock) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-dash-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: USERS.map(u => ({ ...u, created: new Date().toISOString() })), creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dataDir, 'state-u_lea.json'), JSON.stringify({
    unit: 'kg', _rev: 3, lang: 'de',
    workouts: [
      { id: 'w1', name: 'Push A', d: daysAgo(1), start: Date.now() - 86400000, end: Date.now() - 86400000 + 3000000, prs: ['bench'], note: 'felt strong',
        entries: [{ id: 'bench', sets: [{ w: 60, r: 5, done: true }, { w: 40, r: 8, done: true, warmup: true }], photo: 'deadbeef' }] },
      { id: 'w0', name: 'Legs', d: daysAgo(9), start: 1, end: 2, entries: [] },
    ],
    bodyweight: [{ d: daysAgo(14), w: 70 }, { d: daysAgo(1), w: 68.4 }], routines: [{ id: 'r1', name: 'Push A', ex: [{ id: 'bench' }] }],
    measurements: [{ d: daysAgo(3), waist: 80 }], dayNotes: { [daysAgo(2)]: { text: 'knee sore' } }, week: {}, ...lea
  }));
  fs.writeFileSync(path.join(dataDir, 'state-u_marco.json'), JSON.stringify({
    unit: 'kg', _rev: 1,
    routines: [{ id: 'm1', name: 'Full body', ex: [{ id: 'squat' }, { id: 'c_landmine', photo: 'abc' }], photo: 'x' }],
    customEx: [{ id: 'c_landmine', name: 'Landmine press', photo: 'f00d', video: 'beef', muscles: ['shoulders'] }]
  }));
  fs.writeFileSync(path.join(dataDir, 'state-u_tim.json'), JSON.stringify({ unit: 'kg', _rev: 1, workouts: [] }));
  const args = clock === undefined ? ['server.js'] : ['--import', './test/fake-clock.mjs', 'server.js'];
  const child = spawn(process.execPath, args, {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe', ...(clock === undefined ? [] : ['ipc'])],
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', TRAINERS: 'on', ...env }
  });
  const h = { log: '', dataDir };
  child.stdout.on('data', d => h.log += d);
  child.stderr.on('data', d => h.log += d);
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => h.log);
  if (clock !== undefined) {
    const applied = once(child, 'message');
    child.send({ now: clock });
    assert.equal((await applied)[0].now, clock);
  }
  h.call = async (who, method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: `gymsid=${mint(who, clock)}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  h.raw = (who, method, p, body, headers = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { ...(who ? { Cookie: `gymsid=${mint(who, clock)}` } : {}), ...headers }, ...(body ? { body } : {})
  });
  h.state = uid => JSON.parse(fs.readFileSync(path.join(dataDir, `state-${uid}.json`), 'utf8'));
  return h;
}

// Admin, gym, trainer Marco and lead Lena; Lea connects with `scopes` and Marco says yes.
async function connected(h, scopes) {
  const { call } = h;
  const gym = (await call('u_admin', 'POST', '/api/admin/gyms/new', { name: 'FitBox' })).body.gym;
  await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_marco', role: 'trainer' });
  await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_lena', role: 'lead' });
  const { code } = (await call('u_marco', 'POST', '/api/trainer/codes', { gymId: gym.id })).body;
  const preview = (await call('u_lea', 'POST', '/api/sharing/code', { code })).body;
  const conn = (await call('u_lea', 'POST', '/api/sharing/connect', { code, scopes, consent: preview.consent, lang: 'de' })).body;
  assert.equal((await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: conn.id, accept: true })).status, 200);
  return { gym, conn, consent: preview.consent };
}

test('weekly frequency is unknown without a baseline and stays clear for drops below two days', () => {
  const opts = { today: '2026-12-20' };
  const levels = { metrics: 'view' };
  const states = [[], [{ d: '2026-12-12' }, { d: '2026-12-12' }], [{ d: '2026-12-19' }]];
  for (const workouts of states) {
    assert.deepEqual(summarize({ workouts }, levels, opts).weeklyReview, { status: 'unknown' });
    assert.deepEqual(project({ workouts }, levels, opts).metrics.weeklyReview, {
      status: 'unknown', recentPeriod: { from: '2026-12-13', to: '2026-12-19' }, previousPeriod: { from: '2026-12-06', to: '2026-12-12' },
    });
  }
  const workouts = ['2026-12-12', '2026-12-11', '2026-12-19'].map(d => ({ d }));
  assert.deepEqual(summarize({ workouts }, levels, opts).weeklyReview, { status: 'steady', recentDays: 1, previousDays: 2 });
  assert.equal(summarize({ workouts }, { metrics: 'off', workouts: 'view' }, opts).weeklyReview, undefined);
});

test('weekly frequency compares completed days and respects current stats, workout and plan consent', async t => {
  const workouts = [0, -1, 7, 7, 8, 10, 14, 15].map((offset, i) => ({ id: `w${i}`, d: addDays(today, -offset), name: 'Unshared workout' }));
  // Tomorrow must still be in the same week, even if the test runs on Sunday.
  const weekStart = new Date(today + 'T12:00:00Z').getUTCDay() === 0 ? 0 : 1;
  const h = await start(t, {}, { workouts, weekStart, week: { 1: ['r1'], 4: ['r1'] } });
  const { call } = h;
  const { conn, consent } = await connected(h, { metrics: 'view' });
  const listPath = `/api/trainer/members?today=${today}`;
  const detailPath = `/api/trainer/member?id=u_lea&today=${today}&include=workouts,plans,metrics`;
  const previewPath = `/api/sharing/preview?grant=${conn.id}&today=${today}`;
  const weekly = { status: 'low', recentDays: 1, previousDays: 3 };
  const datedReview = {
    ...weekly,
    recentPeriod: { from: addDays(today, -7), to: addDays(today, -1) },
    previousPeriod: { from: addDays(today, -14), to: addDays(today, -8) },
  };
  const share = scopes => call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes, consent });

  const initialSummary = (await call('u_marco', 'GET', listPath)).body.members[0].summary;
  assert.deepEqual(initialSummary.weeklyReview, weekly);
  assert.equal(initialSummary.week.done, 1);
  const detail = await call('u_marco', 'GET', detailPath);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.metrics.weeklyReview, datedReview);
  assert.equal(detail.body.metrics.week.done, 1);
  assert.equal(detail.body.metrics.trainingGoal, undefined);
  assert.equal(detail.body.workouts, undefined);
  assert.equal(detail.body.plans, undefined);
  assert.equal(JSON.stringify(detail.body).includes('Unshared workout'), false);
  assert.equal((await call('u_tim', 'GET', detailPath)).status, 404);

  assert.equal((await share({ metrics: 'view', plans: 'view' })).status, 200);
  const from = weekOf(today, { weekStart });
  const shared = (await call('u_marco', 'GET', detailPath)).body;
  assert.deepEqual(shared.metrics.trainingGoal, { from, to: addDays(from, 6), done: 1, target: 2 });
  assert.equal(shared.workouts, undefined);
  assert.deepEqual((await call('u_lea', 'GET', previewPath)).body.metrics, shared.metrics);
  const summary = (await call('u_marco', 'GET', listPath)).body.members[0].summary;
  assert.equal(summary.trainingGoal, undefined);
  assert.deepEqual(summary.weeklyReview, weekly);
  assert.equal(summary.week.done, shared.metrics.trainingGoal.done);

  assert.equal((await share({ metrics: 'view' })).status, 200);
  for (const [who, url] of [['u_marco', detailPath], ['u_lea', previewPath]]) {
    const revoked = (await call(who, 'GET', url)).body;
    assert.equal(revoked.metrics.trainingGoal, undefined);
    assert.deepEqual(revoked.metrics.weeklyReview, datedReview);
    assert.equal(revoked.plans, undefined);
  }

  assert.equal((await share({ metrics: 'view', workouts: 'view', plans: 'view' })).status, 200);
  assert.equal((await call('u_marco', 'GET', detailPath)).body.metrics.trainingGoal.target, 2);
  assert.equal((await share({ workouts: 'view', plans: 'view' })).status, 200);
  const row = (await call('u_marco', 'GET', listPath)).body.members[0];
  assert.equal(row.levels.metrics, 'off');
  assert.equal(row.summary.weeklyReview, undefined);
  const restricted = await call('u_marco', 'GET', detailPath);
  assert.equal(restricted.status, 200);
  assert.ok(restricted.body.workouts.list.length > 0);
  assert.equal(restricted.body.plans.routines.length, 1);
  assert.equal(restricted.body.metrics, undefined);
  assert.equal((await call('u_lea', 'GET', previewPath)).body.metrics, undefined);
  const assign = await call('u_marco', 'POST', '/api/trainer/assign', { memberIds: ['u_lea'], routineId: 'm1' });
  assert.equal(assign.body.results[0].outcome, 'skipped');
  assert.equal(h.state('u_lea').routines.length, 1);
});

test('trainer surfaces use each student’s civil day at a week boundary while metrics are shared', async t => {
  const clock = Date.parse('2026-12-14T01:30:00Z');
  const sunday = '2026-12-13', monday = '2026-12-14';
  const saoPaulo = 'America/Sao_Paulo', lisbon = 'Europe/Lisbon';
  const workouts = ['2026-12-01', '2026-12-03', '2026-12-05', '2026-12-09', sunday].map((d, i) => ({ id: `w${i}`, d }));
  const profile = { workouts, weekStart: 1, week: { 1: ['r1'], 4: ['r1'] } };
  const h = await start(t, { TRAINERS_LEAD_ACCESS: 'row' }, {
    ...profile, reminder: { tz: saoPaulo }, checkinReminder: { tz: lisbon },
  }, clock);
  const { call } = h;
  const scopes = { metrics: 'view', plans: 'view' };
  const { gym, conn, consent } = await connected(h, scopes);
  const write = (id, patch) => {
    const file = path.join(h.dataDir, `state-${id}.json`);
    fs.writeFileSync(`${file}.new`, JSON.stringify({ ...h.state(id), ...patch }));
    fs.renameSync(`${file}.new`, file);
  };
  write('u_tim', { ...profile, reminder: { tz: lisbon } });
  const { code } = (await call('u_marco', 'POST', '/api/trainer/codes', { gymId: gym.id })).body;
  const timConsent = (await call('u_tim', 'POST', '/api/sharing/code', { code })).body.consent;
  const tim = (await call('u_tim', 'POST', '/api/sharing/connect', { code, scopes, consent: timConsent })).body;
  assert.equal((await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: tim.id, accept: true })).status, 200);
  const group = (await call('u_marco', 'POST', '/api/trainer/classes', { name: 'Grupo' })).body.class;
  assert.equal((await call('u_marco', 'POST', '/api/trainer/classes/update', { id: group.id, revision: 1, grantIds: [conn.id, tim.id] })).status, 200);

  const get = async (who, endpoint) => {
    const result = await call(who, 'GET', endpoint);
    assert.equal(result.status, 200);
    assert.doesNotMatch(JSON.stringify(result.body), /America\/Sao_Paulo|Europe\/Lisbon/);
    return result.body;
  };
  const listPath = `/api/trainer/members?today=${monday}`;
  const classPath = `/api/trainer/class?id=${group.id}&today=${monday}`;
  const gymPath = `/api/gym?id=${gym.id}&today=${monday}`;
  const detailPath = `/api/trainer/member?id=u_lea&today=${monday}`;
  const previewPath = `/api/sharing/preview?grant=${conn.id}&today=${monday}`;
  const sundayReview = { status: 'low', recentDays: 1, previousDays: 3 };
  const mondayReview = { status: 'steady', recentDays: 2, previousDays: 3 };
  const member = (data, id = 'u_lea') => data.members.find(row => row.member.id === id);

  for (const data of [await get('u_marco', listPath), await get('u_lena', gymPath)]) {
    assert.equal(data.today, monday);
    const lea = member(data).summary;
    assert.equal(lea.today, sunday);
    assert.equal(lea.lastWorkout, sunday);
    assert.equal(lea.week.done, 2);
    assert.deepEqual(lea.weeklyReview, sundayReview);
    assert.equal(member(data, 'u_tim').summary.week.done, 0);
    assert.deepEqual(member(data, 'u_tim').summary.weeklyReview, mondayReview);
  }
  const turma = await get('u_marco', classPath);
  assert.deepEqual(member(turma).review, sundayReview);
  assert.deepEqual(member(turma, 'u_tim').review, mondayReview);
  for (const details of [await get('u_marco', detailPath), await get('u_lea', previewPath), await get('u_lena', detailPath)]) {
    assert.equal(details.today, sunday);
    assert.deepEqual(details.metrics.weeklyReview, { ...sundayReview,
      recentPeriod: { from: '2026-12-06', to: '2026-12-12' }, previousPeriod: { from: '2026-11-29', to: '2026-12-05' },
    });
    assert.deepEqual(details.metrics.trainingGoal, { from: '2026-12-07', to: sunday, done: 2, target: 2 });
  }

  write('u_lea', { reminder: { tz: 'Invalid/Zone' }, checkinReminder: { tz: saoPaulo } });
  assert.equal((await get('u_marco', detailPath)).today, sunday);
  write('u_lea', { reminder: { tz: 'Invalid/Zone' }, checkinReminder: null });
  const legacy = await get('u_marco', detailPath);
  assert.equal(legacy.today, monday);
  assert.deepEqual(legacy.metrics.trainingGoal, { from: monday, to: '2026-12-20', done: 0, target: 2 });
  assert.equal((await get('u_marco', detailPath.replace(monday, sunday))).today, sunday);

  write('u_lea', { reminder: { tz: saoPaulo } });
  assert.equal((await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { plans: 'view' }, consent })).status, 200);
  for (const data of [await get('u_marco', listPath), await get('u_lena', gymPath)]) {
    assert.equal(member(data).summary.today, undefined);
    assert.equal(member(data).summary.weeklyReview, undefined);
  }
  assert.equal(member(await get('u_marco', classPath)).review, undefined);
  for (const details of [await get('u_marco', detailPath), await get('u_lea', previewPath), await get('u_lena', detailPath)]) {
    assert.equal(details.today, monday);
    assert.equal(details.metrics, undefined);
  }
});

test('the fixed weekly goal counts valid sessions through today using the member’s week start', () => {
  const opts = { today: '2028-03-01' };
  const levels = { metrics: 'view', plans: 'view' };
  const S = {
    weekStart: 6, scheduleMode: 'week', weekTarget: 7,
    routines: [{ id: 'r1' }, { id: 'r2' }, null],
    week: { 6: 'r1', 1: ['r1', 'r2'], 3: 'r2', 5: ['deleted'] },
    dayPlan: { '2028-03-01': 'rest', '2028-03-02': 'r1' },
    workouts: ['2028-02-25', '2028-02-26', '2028-02-29', '2028-02-29', '2028-02-30', '2028-03-01', '2028-03-02'].map(d => ({ d })),
  };
  const { metrics } = project(S, levels, opts);
  assert.deepEqual(metrics.trainingGoal, { from: '2028-02-26', to: '2028-03-03', done: 4, target: 3 });
  assert.equal(metrics.week.done, metrics.trainingGoal.done);
  assert.equal(project({ ...S, week: {} }, levels, opts).metrics.trainingGoal, undefined);
});

test('the rotation goal follows the Central and a started coach queue keeps its own progress', () => {
  const opts = { today: '2026-12-20' };
  const levels = { metrics: 'view', plans: 'view' };
  const routines = [{ id: 'r1', name: 'Push' }, { id: 'r2', name: 'Pull' }];
  const S = { weekStart: 0, week: { 1: ['r1'] }, routines, weekTarget: '3.6', workouts: [{ d: opts.today }] };
  const goal = { from: '2026-12-20', to: '2026-12-26', done: 1, target: 4 };
  const goalOf = state => project(state, levels, opts).metrics.trainingGoal;
  assert.deepEqual(goalOf({ ...S, scheduleMode: 'rotation' }), goal);

  const queue = { ids: ['r1', 'r1', 'r2', 'deleted'], startsOn: '2026-12-18', since: 0 };
  const rotation = { ...S, scheduleMode: 'week', rotation: { id: 'loop' }, queue: { ...queue, rotationId: 'loop' } };
  assert.deepEqual(goalOf(rotation), goal);
  for (const weekTarget of [undefined, 0, true, 8]) assert.equal(goalOf({ ...rotation, weekTarget }), undefined);
  assert.deepEqual(goalOf({ ...S, queue: { ...queue, startsOn: '2026-12-21' } }), { ...goal, target: 1 });

  // The same external pass can take days or cross a week. A repeated weekday preview isn't a goal.
  const coach = { ...S, scheduleMode: 'rotation', rotation: { id: 'saved-loop' }, queue };
  assert.equal(goalOf(coach), undefined);
  const finished = [{ d: '2026-12-19', name: 'Push', routineIds: ['r1'] }, { d: opts.today, name: 'Pull', routineIds: ['r2'] }];
  assert.equal(goalOf({ ...coach, workouts: finished }), undefined);
  assert.equal(goalOf({ ...coach, queue: { ...queue, startsOn: '2026-02-30' } }), undefined);
});

test('trainer templates are private snapshots and assignments add copies without replacing a routine or full weekday', async t => {
  const existingIds = ['r1', 'r2', 'r3', 'r4'];
  const h = await start(t, {}, {
    week: { 1: existingIds }, routines: existingIds.map(id => ({ id, name: `Existing ${id}`, ex: [{ id: 'bench' }] })),
  });
  const { call } = h;
  const file = path.join(h.dataDir, 'state-u_marco.json');
  fs.writeFileSync(file, JSON.stringify({
    _rev: 1, unit: 'lb', workouts: [{ id: 'owner-workout' }],
    routines: [{ id: 7, name: 'My training', history: ['private-history'], ex: [{
      id: 'c_mine', sets: 3, reps: 8, restSec: 90, weight: 140, note: 'private-note', warmup: 'own',
      warmupRows: [{ r: 5, wp: 55, fromWorkout: 'private-workout' }], intensifier: { type: 'dropset', pct: 15, notes: 'private-intensity' },
    }] }],
    customEx: [{ id: 'c_mine', n: 'My landmine press', eq: 'barbell', media: { hash: 'private-media' } }],
  }));
  const { conn, consent } = await connected(h, { metrics: 'view', plans: 'apply' });
  const endpoint = '/api/trainer/templates';
  assert.equal((await call('u_lea', 'GET', endpoint)).status, 404);
  assert.equal((await call('u_lena', 'GET', endpoint)).status, 404, 'a gym lead is not a trainer');
  assert.deepEqual((await call('u_marco', 'GET', endpoint)).body.templates, []);
  assert.equal((await call('u_marco', 'POST', endpoint, { routineId: 'r1', memberId: 'u_lea', name: 'Try to snapshot a member' })).status, 404);

  const made = await call('u_marco', 'POST', endpoint, { routineId: 7, name: 'Base strength', folder: 'Strength' });
  assert.equal(made.status, 201);
  const template = made.body.template;
  const custom = template.customEx[0];
  assert.equal(custom.n, 'My landmine press');
  assert.notEqual(custom.id, 'c_mine');
  assert.equal(template.ownerId, undefined);
  assert.deepEqual(template.routine.ex[0], {
    id: custom.id, sets: 3, reps: 8, restSec: 90, warmup: 'own', warmupRows: [{ wp: 55, r: 5 }], intensifier: { type: 'dropset', pct: 15 },
  });
  assert.doesNotMatch(JSON.stringify(template), /private-|owner-workout/);

  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_tim', free: true });
  assert.deepEqual((await call('u_tim', 'GET', endpoint)).body.templates, []);
  assert.equal((await call('u_tim', 'POST', `${endpoint}/update`, { id: template.id, revision: 1, name: 'Steal' })).status, 404);
  assert.equal((await call('u_tim', 'POST', `${endpoint}/delete`, { id: template.id, revision: 1 })).status, 404);
  assert.equal((await call('u_tim', 'POST', '/api/trainer/assign', { templateId: template.id, templateRevision: 1, memberIds: ['u_lea'] })).status, 404);

  fs.writeFileSync(file, JSON.stringify({ _rev: 2, unit: 'kg', routines: [] }));
  const renamed = await call('u_marco', 'POST', `${endpoint}/update`, { id: template.id, revision: 1, name: 'Foundation', folder: 'Phase one' });
  assert.equal(renamed.body.template.revision, 2);
  assert.equal(renamed.body.template.routine.name, 'Foundation');
  assert.equal(renamed.body.template.routine.ex[0].sets, 3);
  assert.equal(renamed.body.template.folder, 'Phase one');

  const assign = (templateRevision, day) => call('u_marco', 'POST', '/api/trainer/assign', { templateId: template.id, templateRevision, memberIds: ['u_lea'], day });
  assert.equal((await assign(1)).body.code, 'template-changed');
  assert.equal((await assign(2, 1)).body.results[0].reason, 'week-full');
  assert.deepEqual(h.state('u_lea').week[1], existingIds);
  assert.equal(h.state('u_lea').routines.length, existingIds.length);
  assert.equal((await assign(2)).body.applied, 1);
  assert.equal((await assign(2)).body.applied, 1);
  const profile = h.state('u_lea');
  const copies = profile.routines.filter(r => r.origin?.sourceId === template.id);
  assert.equal(copies.length, 2);
  assert.notEqual(copies[0].id, copies[1].id);
  assert.equal(copies[0].origin.version, 2);
  assert.equal(profile.customEx.filter(c => c.id === custom.id).length, 1);
  assert.deepEqual(profile.routines.filter(r => existingIds.includes(r.id)).map(r => r.id), existingIds);
  assert.equal(profile.workouts.length, 2);

  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view' }, consent });
  assert.equal((await assign(2)).body.skipped, 1);
  assert.equal((await call('u_marco', 'POST', `${endpoint}/delete`, { id: template.id, revision: 1 })).status, 409);
  assert.equal((await call('u_marco', 'POST', `${endpoint}/delete`, { id: template.id, revision: 2 })).status, 200);
  assert.equal((await assign(2)).status, 404);
  assert.equal(h.state('u_lea').routines.length, existingIds.length + 2);
});

test('a template suggested before consent is revoked cannot be accepted afterward', async t => {
  const h = await start(t);
  const { call } = h;
  const { conn, consent } = await connected(h, { metrics: 'view', plans: 'suggest' });
  const made = await call('u_marco', 'POST', '/api/trainer/templates', { routineId: 'm1', name: 'Starter' });
  const template = made.body.template;
  const result = await call('u_marco', 'POST', '/api/trainer/assign', { templateId: template.id, templateRevision: template.revision, memberIds: ['u_lea'] });
  assert.equal(result.body.suggested, 1);
  const item = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.kind === 'suggest');
  assert.ok(item);
  assert.equal(h.state('u_lea').routines.length, 1);
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, consent, scopes: { metrics: 'view' } });
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: item.id, accept: true })).status, 410);
  assert.equal(h.state('u_lea').routines.length, 1);
});

test('trainer classes manage active links and distribute templates with exact consent for each selected member', async t => {
  const h = await start(t);
  const { call } = h;
  const { conn, consent } = await connected(h, { metrics: 'off', plans: 'suggest' });
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  await call('u_admin', 'POST', '/api/admin/user/trainer/seats', { id: 'u_marco', limit: 2 });
  const code = (await call('u_marco', 'POST', '/api/trainer/codes', { maxUses: 3 })).body.code;
  const privateLink = async (member, scopes, accept = true) => {
    const { body: preview } = await call(member, 'POST', '/api/sharing/code', { code });
    const linked = await call(member, 'POST', '/api/sharing/connect', { code, scopes, consent: preview.consent });
    assert.equal(linked.status, 200);
    if (accept) assert.equal((await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: linked.body.id, accept: true })).status, 200);
    return linked.body.id;
  };
  const leaPrivate = await privateLink('u_lea', { metrics: 'view', plans: 'apply' });
  const tim = await privateLink('u_tim', { metrics: 'view', plans: 'apply' });
  const waiting = await privateLink('u_admin', { metrics: 'view', plans: 'apply' }, false);
  const timOriginal = ['a', 'b', 'c', 'd'];
  fs.writeFileSync(path.join(h.dataDir, 'state-u_tim.json'), JSON.stringify({
    _rev: 2, unit: 'kg', week: { 1: timOriginal }, routines: timOriginal.map(id => ({ id, name: id, ex: [{ id: 'bench' }] })),
    workouts: [4, 8, 9, 12].map((d, i) => ({ id: `w${i}`, d: addDays(today, -d), name: 'Tim’s private workout title' })),
  }));

  const root = '/api/trainer/classes';
  const created = await call('u_marco', 'POST', root, { name: 'Beginners' });
  assert.equal(created.status, 201);
  const group = created.body.class;
  assert.deepEqual(group, { id: group.id, name: 'Beginners', revision: 1, memberCount: 0 });
  const detailPath = `/api/trainer/class?id=${group.id}&today=${today}`;
  const save = body => call('u_marco', 'POST', `${root}/update`, { id: group.id, ...body });
  assert.equal((await call('u_lena', 'GET', detailPath)).status, 404);
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_lena', free: true });
  assert.equal((await call('u_lena', 'GET', detailPath)).status, 404);
  assert.deepEqual((await call('u_lena', 'GET', root)).body.classes, []);
  assert.equal((await call('u_lena', 'POST', `${root}/delete`, { id: group.id, revision: 1 })).status, 404);
  assert.equal((await save({ revision: 1, grantIds: [waiting] })).body.code, 'class-members');
  assert.equal((await save({ revision: 1, grantIds: [conn.id, leaPrivate] })).body.code, 'class-members');
  assert.equal((await save({ revision: 1, name: 'Strength', grantIds: [conn.id, tim] })).body.class.revision, 2);
  assert.equal((await save({ revision: 1, name: 'Stale' })).body.code, 'class-changed');
  assert.deepEqual((await call('u_marco', 'GET', root)).body.classes, [{ id: group.id, revision: 2, name: 'Strength', memberCount: 2 }]);

  const detail = (await call('u_marco', 'GET', detailPath)).body;
  assert.equal(detail.eligible.some(m => m.grantId === waiting), false);
  assert.deepEqual(detail.members[0].levels, { metrics: 'off', plans: 'suggest' });
  assert.equal(detail.members[0].review, undefined, 'a different link cannot reveal the student’s metrics');
  assert.deepEqual(detail.members[1].review, { status: 'low', recentDays: 1, previousDays: 3 });
  assert.doesNotMatch(JSON.stringify(detail), /private workout title/);
  assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.seats.used, 2, 'class organization cannot allocate seats');

  const model = (await call('u_marco', 'POST', '/api/trainer/templates', { name: 'Squat', routineId: 'm1' })).body.template;
  const assign = (memberIds, day) => call('u_marco', 'POST', '/api/trainer/assign', { classId: group.id, templateId: model.id, templateRevision: model.revision, memberIds, day });
  assert.equal((await call('u_marco', 'POST', '/api/trainer/assign', { classId: group.id, routineId: 'm1', memberIds: ['u_lea'] })).status, 400);
  const mixed = (await assign(['u_lea', 'u_tim', 'u_admin'], 1)).body;
  assert.equal(mixed.suggested, 1, 'the gym connection suggests even when a private connection can apply');
  assert.deepEqual(mixed.results[1], { memberId: 'u_tim', name: 'Tim', outcome: 'skipped', reason: 'week-full' });
  assert.deepEqual(mixed.results[2], { memberId: 'u_admin', name: '', outcome: 'skipped', reason: 'not-in-class' });
  assert.equal(h.state('u_lea').routines.length, 1);
  assert.deepEqual(h.state('u_tim').week[1], timOriginal);
  assert.equal((await assign(['u_tim'])).body.applied, 1);
  assert.equal(h.state('u_tim').routines.length, 5);
  assert.equal(h.state('u_tim').routines.at(-1).origin.sourceId, model.id);

  const suggestion = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.kind === 'suggest');
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, consent, scopes: { metrics: 'view', plans: 'off' } });
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: suggestion.id, accept: true })).status, 410);
  assert.equal((await assign(['u_lea'])).body.results[0].reason, 'level');
  assert.equal(h.state('u_lea').routines.length, 1);

  assert.equal((await save({ revision: 2, grantIds: [conn.id] })).body.class.memberCount, 1);
  assert.deepEqual((await assign(['u_tim'])).body.results[0], { memberId: 'u_tim', name: '', outcome: 'skipped', reason: 'not-in-class' });
  assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.seats.used, 2, 'removing a class member leaves the student connected');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/disconnect', { id: conn.id })).status, 200);
  assert.equal((await call('u_marco', 'GET', detailPath)).body.class.memberCount, 0);
  assert.equal((await call('u_marco', 'POST', `${root}/delete`, { id: group.id, revision: 4 })).status, 200);
  assert.equal((await call('u_marco', 'GET', detailPath)).status, 404);
  assert.equal((await call('u_marco', 'GET', '/api/trainer')).body.seats.used, 2);
});

test('undoing a class assignment asks before removing the copy from a newer student schedule', async t => {
  const routines = ['r1', 'r2', 'r3'].map(id => ({ id, name: id, ex: [{ id: 'bench' }] }));
  const h = await start(t, {}, { routines, week: { 1: 'r1', 5: ['r3'] }, weekApart: { 1: true, 3: true } });
  const { call, state } = h;
  const { conn } = await connected(h, { plans: 'apply' });
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  const { body: { class: group } } = await call('u_marco', 'POST', '/api/trainer/classes', { name: 'Strength' });
  assert.equal((await call('u_marco', 'POST', '/api/trainer/classes/update', {
    id: group.id, revision: group.revision, grantIds: [conn.id],
  })).status, 200);
  const { body: { template } } = await call('u_marco', 'POST', '/api/trainer/templates', { name: 'Class workout', routineId: 'm1' });
  const assign = async () => {
    const result = await call('u_marco', 'POST', '/api/trainer/assign', {
      classId: group.id, memberIds: ['u_lea'], templateId: template.id, templateRevision: template.revision, day: 1,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.applied, 1);
    const copied = state('u_lea').routines.find(r => r.origin?.sourceId === template.id).id;
    const { body: { undo } } = await call('u_lea', 'GET', '/api/sharing/inbox');
    return { copied, id: undo.find(row => row.summary.some(op => op.id === copied)).id };
  };
  const undo = (id, force) => call('u_lea', 'POST', '/api/sharing/undo', { id, force });
  const savePlan = async patch => {
    const { body: current } = await call('u_lea', 'GET', '/api/data');
    assert.equal((await call('u_lea', 'PUT', '/api/data', { baseRev: current.rev, baseWid: current.state._wid,
      stamped: true, state: { ...current.state, ...patch } })).status, 200);
  };

  // Without a newer reference, the original scalar weekday value is restored as it was.
  const initial = await assign();
  assert.equal((await undo(initial.id)).status, 200);
  assert.deepEqual(state('u_lea').week, { 1: 'r1', 5: ['r3'] });
  assert.equal(state('u_lea').customEx.length, 0);

  const { id, copied } = await assign();
  const assigned = state('u_lea');
  const pinned = addDays(today, 1), rest = addDays(today, 2), unrelated = addDays(today, 3);
  const rotation = { id: 'loop', sequence: [copied, 'rest', 'r2', copied, 'r3'], at: 2, label: 'Strength days' };
  const queue = { ids: ['r2', copied, 'r3'], startsOn: today, since: 30, rotationId: 'loop', strict: true };
  const weekday = { ...assigned.week, 2: copied, 3: ['r2', copied, 'r3'] };
  const overrides = { [pinned]: copied, [rest]: 'rest', [unrelated]: 'r3' };

  // Each reference independently blocks Undo, while the original assigned Monday is unchanged.
  for (const extra of [{ week: weekday }, { dayPlan: overrides }, { queue }, { rotation }]) {
    await savePlan({ week: assigned.week, dayPlan: {}, queue: null, rotation: null, ...extra });
    const before = state('u_lea');
    const conflict = await undo(id);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'changed-since');
    assert.equal(conflict.body.removesScheduledCopy, true);
    assert.deepEqual(state('u_lea'), before, 'declining the confirmation leaves disk and revision unchanged');
  }

  // The student also changes Monday, uses a copied custom exercise and completes a session.
  // The confirmed undo works on the latest snapshot and removes only the copy's schedule links.
  const custom = template.customEx[0].id;
  const historic = { ...assigned.workouts[0], routineId: copied, routineIds: [copied],
    entries: [{ id: custom, sets: [{ w: 20, r: 6, done: true }] }] };
  await savePlan({ week: { ...weekday, 1: ['r3', copied, 'r1'] }, dayPlan: overrides, queue, rotation,
    workouts: [historic, ...assigned.workouts.slice(1)], weekApart: { 1: true, 3: true, 5: true } });
  const before = state('u_lea');
  assert.equal((await undo(id, true)).status, 200);
  const restored = state('u_lea');
  assert.deepEqual(restored.week, { 1: ['r3', 'r1'], 3: ['r2', 'r3'], 5: ['r3'] });
  assert.deepEqual(restored.dayPlan, { [rest]: 'rest', [unrelated]: 'r3' });
  assert.deepEqual(restored.weekApart, before.weekApart);
  assert.deepEqual(restored.queue, { ...queue, ids: ['r2', 'r3'] });
  assert.deepEqual(restored.rotation, { ...rotation, sequence: ['rest', 'r2', 'r3'], at: 1 });
  assert.deepEqual(restored.routines, routines);
  assert.deepEqual(restored.customEx, before.customEx);
  assert.deepEqual(restored.workouts, before.workouts);
  assert.ok(restored.deleted.routines[copied] > 0);
  for (const key of ['week.1', 'week.2', 'week.3', `dayPlan.${pinned}`, 'queue', 'rotation']) {
    assert.equal(restored.edited[key], restored._ts);
  }
  assert.equal((await undo(id, true)).body.code, 'already-undone');
});

test('connect, share, read, assign, suggest, comment, undo, lead, disconnect: 403', async t => {
  const h = await start(t);
  const { call } = h;
  // Off for strangers: Tim is nobody's trainer and Lea is nobody's member yet.
  assert.equal((await call('u_tim', 'GET', '/api/trainer/member?id=u_lea')).status, 404);

  const { gym, conn, consent } = await connected(h, { metrics: 'view', workouts: 'view', plans: 'apply', bodyweight: 'suggest' });
  // Lea hears about it: a notice in her inbox ("Marco is now your trainer").
  let inbox = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  assert.equal(inbox.items.find(i => i.kind === 'notice').notice, 'connected');
  assert.equal(inbox.unseen, 1);

  // The list: last workout, streak, the PR flag, the weight trend.
  const list = (await call('u_marco', 'GET', `/api/trainer/members?today=${today}`)).body;
  assert.equal(list.members.length, 1);
  const row = list.members[0];
  assert.equal(row.member.name, 'Lea');
  assert.equal(row.summary.lastWorkout, daysAgo(1));
  assert.ok(row.summary.streak >= 1);
  assert.ok(row.summary.flags.some(f => f.kind === 'pr' && f.ex.includes('bench')));
  assert.ok(row.summary.flags.some(f => f.kind === 'weight' && f.delta === -1.6));

  // The detail: workouts without notes and media, plans, weight. Nothing of measurements or notes.
  let d = (await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.deepEqual(d.shared.sort(), ['bodyweight', 'metrics', 'plans', 'workouts']);
  assert.equal(d.workouts.list[0].id, 'w1');
  assert.equal(d.workouts.list[0].note, undefined);
  assert.equal(JSON.stringify(d.workouts).includes('deadbeef'), false);
  assert.equal(d.workouts.list[0].volume, 300);              // the warm-up does not count
  assert.equal(d.measurements, undefined);
  assert.equal(d.notes, undefined);
  assert.equal(d.plans.routines[0].name, 'Push A');
  // ...and it is in her log, once per category and day.
  const lg = (await call('u_lea', 'GET', '/api/sharing/log')).body.log;
  assert.ok(lg.some(e => e.ev === 'access' && e.cat === 'workouts' && e.actor.name === 'Marco'));

  // Assign Marco's own routine, onto Mondays: applied directly (plans at "Change directly").
  const revBefore = h.state('u_lea')._rev;
  const as = (await call('u_marco', 'POST', '/api/trainer/assign', { memberIds: ['u_lea', 'u_tim'], routineId: 'm1', day: 1, message: 'Take it easy the first week' })).body;
  assert.deepEqual(as.results.map(r => r.outcome), ['applied', 'skipped']);
  // Tim is not Marco's: skipped, and his name is not handed out either; an unknown id looks the same.
  assert.deepEqual(as.results[1], { memberId: 'u_tim', name: '', outcome: 'skipped', reason: 'not-shared' });
  const ghost = (await call('u_marco', 'POST', '/api/trainer/assign', { memberIds: ['u_ghost'], routineId: 'm1' })).body.results[0];
  assert.deepEqual(ghost, { memberId: 'u_ghost', name: '', outcome: 'skipped', reason: 'not-shared' });
  let S = h.state('u_lea');
  assert.equal(S._rev, revBefore + 1);
  const copy = S.routines.find(r => r.name === 'Full body');
  assert.equal(copy._by.name, 'Marco');
  assert.equal(copy.origin.kind, 'trainer');
  assert.equal(copy.origin.sourceId, 'm1');
  assert.equal(copy.photo, undefined);
  assert.ok(copy._ts > 0);
  assert.deepEqual(S.week['1'], [copy.id]);
  assert.ok(S.edited['week.1'] > 0);
  const land = S.customEx.find(c => c.id === 'c_landmine');
  assert.equal(land.name, 'Landmine press');
  assert.equal(land.photo, undefined); assert.equal(land.video, undefined);
  // Her phone, still on the old revision, gets a conflict and merges like with a second device.
  const stale = await call('u_lea', 'PUT', '/api/data', { state: { ...S, routines: [] }, baseRev: revBefore, stamped: true });
  assert.equal(stale.status, 409);
  assert.ok(stale.body.state.routines.some(r => r.id === copy.id));

  // A weigh-in: bodyweight only at "Suggest", so it waits in her inbox.
  const op = (await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'bodyweight.put', d: today, w: 68.1 }] })).body;
  assert.deepEqual([op.applied, op.suggested], [0, 1]);
  assert.equal(h.state('u_lea').bodyweight.some(e => e.d === today), false);
  // Measurements are not shared at all: refused.
  assert.equal((await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'measurement.put', d: today, values: { waist: 79 } }] })).status, 403);
  // Junk never gets through.
  assert.equal((await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'custom.put', exercise: { id: 'x' } }] })).status, 400);
  inbox = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  const sug = inbox.items.find(i => i.kind === 'suggest');
  assert.equal(sug.ops, undefined);                          // the client sees what it does, not the ops
  assert.equal(sug.summary[0].kind, 'bodyweight.put');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: sug.id, accept: true })).body.status, 'accepted');
  assert.equal(h.state('u_lea').bodyweight.find(e => e.d === today)._by.name, 'Marco');

  // A comment on the workout lands in her inbox; Marco sees his own comments in the detail.
  assert.equal((await call('u_marco', 'POST', '/api/trainer/comment', { memberId: 'u_lea', workoutId: 'w1', text: 'Clean reps! 62.5 next week.' })).status, 200);
  assert.equal((await call('u_marco', 'POST', '/api/trainer/comment', { memberId: 'u_lea', workoutId: 'nope', text: 'x' })).status, 404);
  d = (await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.equal(d.comments.find(c => c.workoutId === 'w1').text, 'Clean reps! 62.5 next week.');
  assert.equal(d.changes.length, 1);

  // Lea undoes the assignment: the routine and the Monday go, as her own newest change.
  inbox = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  const ch = inbox.undo.find(u => !u.accepted);
  assert.equal(ch.canUndo, true);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: ch.id })).status, 200);
  S = h.state('u_lea');
  assert.equal(S.routines.some(r => r.id === copy.id), false);
  assert.ok(S.deleted.routines[copy.id] > 0);
  assert.equal(S.week['1'], undefined);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: ch.id })).status, 409);

  // The gym lead sees Lea, never more than view, and cannot change anything.
  const g = (await call('u_lena', 'GET', `/api/gym?id=${gym.id}`)).body;
  assert.equal(g.members[0].member.name, 'Lea');
  assert.equal(g.members[0].sharesWithLead, true);
  assert.equal(g.members[0].trainers[0].name, 'Marco');
  assert.equal(g.trainers[0].members, 1);
  const ld = (await call('u_lena', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.equal(ld.levels.plans, 'view');
  assert.equal((await call('u_lena', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', day: 2, ids: ['r1'] }] })).status, 403);
  assert.equal((await call('u_tim', 'GET', `/api/gym?id=${gym.id}`)).status, 404);

  // Workouts off: the detail drops them at once.
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'off', plans: 'apply' }, consent });
  d = (await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.equal(d.workouts, undefined);

  // She disconnects: Marco knew her, so he hears 403, not "who?". Reads, writes and comments all.
  assert.equal((await call('u_lea', 'POST', '/api/sharing/disconnect', { id: conn.id })).status, 200);
  const gone = await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`);
  assert.equal(gone.status, 403);
  assert.equal(gone.body.code, 'not-shared');
  assert.equal((await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', day: 2, ids: ['r1'] }] })).status, 403);
  assert.equal((await call('u_marco', 'POST', '/api/trainer/comment', { memberId: 'u_lea', workoutId: 'w1', text: 'hi' })).status, 403);
  assert.equal((await call('u_marco', 'GET', '/api/trainer/members')).body.members.length, 0);
  // Tim, who never knew her, still hears 404.
  assert.equal((await call('u_tim', 'GET', '/api/trainer/member?id=u_lea')).status, 404);
});

test('a suggestion of a connection that ended lapses; "changed since" asks before undoing', async t => {
  const h = await start(t);
  const { call } = h;
  const { conn } = await connected(h, { metrics: 'view', plans: 'suggest', bodyweight: 'apply' });
  await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', day: 3, ids: ['r1'] }] });
  const done = (await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'bodyweight.put', d: today, w: 67 }] })).body;
  assert.equal(done.applied, 1);
  // Lea changes the same weigh-in herself on her phone...
  const S = h.state('u_lea');
  const mine = S.bodyweight.map(e => (e.d === today ? { d: today, w: 66.5, t: Date.now() + 5000 } : e));
  assert.equal((await call('u_lea', 'PUT', '/api/data', { state: { ...S, bodyweight: mine }, baseRev: S._rev, stamped: true })).status, 200);
  // ...so Undo asks first, and goes through when she says so.
  const u = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.undo[0];
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: u.id })).body.code, 'changed-since');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: u.id, force: true })).status, 200);
  assert.equal(h.state('u_lea').bodyweight.some(e => e.d === today), false);
  // Marco disconnects her; his open suggestion lapses and cannot be taken any more.
  await call('u_marco', 'POST', '/api/trainer/disconnect', { id: conn.id });
  const sug = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.kind === 'suggest');
  assert.equal(sug.status, 'expired');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: sug.id, accept: true })).status, 410);
});

test('gym join code, and a trainer leaving: stay connected privately', async t => {
  const h = await start(t);
  const { call } = h;
  const { gym } = await connected(h, { metrics: 'view', workouts: 'view' });
  // Lena hands out the gym's code; Marco, not a lead, cannot.
  assert.equal((await call('u_marco', 'POST', '/api/gym/code', { gymId: gym.id })).status, 403);
  const gc = (await call('u_lena', 'POST', '/api/gym/code', { gymId: gym.id })).body;
  assert.match(gc.code, /^GY-/);
  const pv = (await call('u_tim', 'POST', '/api/sharing/code', { code: gc.code })).body;
  assert.equal(pv.kind, 'gym');
  assert.equal(pv.consent.kind, 'lead');
  assert.equal((await call('u_tim', 'POST', '/api/sharing/connect', { code: gc.code, leadScopes: { metrics: 'view' }, consent: pv.consent })).status, 200);
  assert.equal((await call('u_tim', 'POST', '/api/sharing/connect', { code: gc.code, consent: pv.consent })).status, 409);
  let g = (await call('u_lena', 'GET', `/api/gym?id=${gym.id}`)).body;
  const tim = g.members.find(m => m.member.id === 'u_tim');
  assert.equal(tim.sharesWithLead, true);
  assert.equal(tim.levels.metrics, 'view');
  assert.equal(tim.levels.workouts, 'off');

  // Lena takes Marco off the gym. Lea's connection pauses; Marco may not train outside a gym, so
  // there is nothing to offer her, and it simply waits for him to come back.
  assert.equal((await call('u_lena', 'POST', '/api/gym/staff', { gymId: gym.id, user: 'u_marco', on: false })).status, 200);
  assert.equal((await call('u_marco', 'GET', `/api/trainer/member?id=u_lea`)).status, 403);
  assert.equal((await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.some(i => i.kind === 'offer'), false);
  assert.equal((await call('u_lena', 'POST', '/api/gym/staff', { gymId: gym.id, user: 'u_marco', on: true })).status, 200);
  assert.equal((await call('u_marco', 'GET', `/api/trainer/member?id=u_lea`)).status, 200);
  // Now an admin lets him train freely, and Lena takes him off again: this time Lea gets the offer.
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  assert.equal((await call('u_lena', 'POST', '/api/gym/staff', { gymId: gym.id, user: 'u_marco', on: false })).status, 200);
  const offer = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.kind === 'offer');
  assert.deepEqual(offer.names, ['Marco', 'FitBox']);
  assert.ok(offer.expires > Date.now() + 29 * 86400000);
  // She keeps him: a private connection, without the lead row, working at once.
  const sharing = (await call('u_lea', 'GET', '/api/sharing')).body;
  const yes = (await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: offer.id, accept: true, consent: sharing.consent })).body;
  assert.equal(yes.status, 'accepted');
  assert.equal(yes.paused, null);
  const list = (await call('u_marco', 'GET', '/api/trainer/members')).body.members;
  assert.equal(list.length, 1);
  assert.equal(list[0].gym, null);
  assert.equal(list[0].levels.workouts, 'view');
  // The gym lead still sees Lea through her own lead row; the old studio grant is over.
  g = (await call('u_lena', 'GET', `/api/gym?id=${gym.id}`)).body;
  assert.equal(g.members.find(m => m.member.id === 'u_lea').sharesWithLead, true);
  assert.equal(g.members.find(m => m.member.id === 'u_lea').trainers.length, 0);
});

test('nothing of it with TRAINERS off', async t => {
  const h = await start(t, { TRAINERS: '' });
  for (const [m, p] of [['GET', '/api/trainer/members'], ['GET', '/api/trainer/member?id=u_lea'], ['POST', '/api/trainer/ops'], ['GET', '/api/sharing/inbox'], ['GET', '/api/gym?id=x']]) {
    const r = await h.call('u_marco', m, p, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 404, p);
    assert.equal(r.body.code, 'trainers-off');
  }
});

test('progress photos: a trainer with the photos grant sees them, without it 403, other media never', async t => {
  const day = M.jpeg(1200), onWorkout = M.jpeg(1300), custom = M.jpeg(1400), video = M.jpeg(1500);
  const ref = (b, mime = 'image/jpeg') => ({ kind: 'image', hash: M.sha(b), mime, size: b.length, width: 3, height: 4, at: 1 });
  const h = await start(t, {}, {
    dayPhotos: { [M.sha(day)]: { d: daysAgo(4), m: ref(day), _ts: 1 } },
    customEx: [{ id: 'c_me', name: 'Mine', media: ref(custom) }],
    avatar: { m: ref(video) },
  });
  const { call } = h;
  // The workout photo rides on w1 (the fixture's first workout).
  const S = h.state('u_lea');
  S.workouts[0].media = [ref(onWorkout)];
  fs.writeFileSync(path.join(h.dataDir, 'state-u_lea.json'), JSON.stringify(S));
  for (const b of [day, onWorkout, custom, video]) {
    assert.equal((await h.raw('u_lea', 'PUT', `/api/media/${M.sha(b)}`, b, { 'Content-Type': 'image/jpeg', Origin: 'http://localhost:8080' })).status, 201);
  }
  const photo = (who, b) => h.raw(who, 'GET', `/api/trainer/member/photo?id=u_lea&hash=${M.sha(b)}`);

  // Nobody's trainer yet: 404, nothing to learn.
  assert.equal((await photo('u_tim', day)).status, 404);
  const { conn, consent } = await connected(h, { metrics: 'view', workouts: 'view' });
  // Connected, but photos are not shared: 403, and the detail has no photos at all.
  const no = await photo('u_marco', day);
  assert.equal(no.status, 403);
  assert.equal((await no.json()).code, 'level');
  assert.equal((await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body.photos, undefined);
  assert.equal((await photo('u_tim', day)).status, 404);

  // She shares them: both progress photos, newest first, with the locked-down headers.
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'view', photos: 'view' }, consent });
  const d = (await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.equal(d.photos.count, 2);
  assert.deepEqual(d.photos.items.map(p => p.hash), [M.sha(onWorkout), M.sha(day)]);
  assert.equal(d.photos.items[0].workoutId, 'w1');
  const ok = await photo('u_marco', day);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.match(ok.headers.get('content-security-policy'), /sandbox/);
  assert.ok(Buffer.from(await ok.arrayBuffer()).equals(day));
  assert.equal((await photo('u_marco', onWorkout)).status, 200);
  // Her custom exercise's picture and her profile picture are not progress photos.
  assert.equal((await photo('u_marco', custom)).status, 404);
  assert.equal((await photo('u_marco', video)).status, 404);
  assert.equal((await h.raw('u_marco', 'GET', '/api/trainer/member/photo?id=u_lea&hash=nope')).status, 400);
  // Her own media route still only ever answers her.
  assert.equal((await h.raw('u_marco', 'GET', `/api/media/${M.sha(day)}`)).status, 404);
  // The look is in her log.
  const lg = (await call('u_lea', 'GET', '/api/sharing/log')).body.log;
  assert.ok(lg.some(e => e.ev === 'access' && e.cat === 'photos' && e.actor.name === 'Marco'));

  // Photos off again: 403 on the very next file.
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'view', photos: 'off' }, consent });
  assert.equal((await photo('u_marco', day)).status, 403);
});

test('workout.edit: a correction applied with "Change directly", suggested otherwise, undone by the member', async t => {
  const h = await start(t);
  const { call } = h;
  const { conn, consent } = await connected(h, { metrics: 'view', workouts: 'apply' });
  const fix = { op: 'workout.edit', id: 'w1', sets: [{ e: 0, s: 0, ex: 'bench', w: 62.5 }] };
  const r = (await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [fix] })).body;
  assert.deepEqual([r.applied, r.suggested], [1, 0]);
  let w = h.state('u_lea').workouts.find(x => x.id === 'w1');
  assert.equal(w.entries[0].sets[0].w, 62.5);
  assert.equal(w._edit.name, 'Marco');
  assert.equal(w.note, 'felt strong');                      // the rest of her workout untouched
  const d = (await call('u_marco', 'GET', `/api/trainer/member?id=u_lea&today=${today}`)).body;
  assert.equal(d.workouts.list[0]._edit.name, 'Marco');
  assert.equal(d.changes[0].summary[0].kind, 'workout.edit');
  // Her Undo puts the 60 back.
  const inbox = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: inbox.undo[0].id })).status, 200);
  w = h.state('u_lea').workouts.find(x => x.id === 'w1');
  assert.equal(w.entries[0].sets[0].w, 60);

  // At "Suggest" it waits for her; at "See" it is refused.
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'suggest' }, consent });
  const s = (await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ ...fix, name: 'Push A (fixed)' }] })).body;
  assert.deepEqual([s.applied, s.suggested], [0, 1]);
  assert.equal(h.state('u_lea').workouts.find(x => x.id === 'w1').name, 'Push A');
  await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes: { metrics: 'view', workouts: 'view' }, consent });
  assert.equal((await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [fix] })).status, 403);
  const stale = await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: s.suggestionId, accept: true });
  assert.equal(stale.status, 410);
  assert.equal(stale.body.code, 'expired');
  assert.equal(h.state('u_lea').workouts.find(x => x.id === 'w1').name, 'Push A');
});

test('Personal activity and pending counts follow the current sharing, while the member keeps history and Undo', async t => {
  const { call, state } = await start(t);
  assert.equal((await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true })).status, 200);
  const { code } = (await call('u_marco', 'POST', '/api/trainer/codes', {})).body;
  const { consent } = (await call('u_lea', 'POST', '/api/sharing/code', { code })).body;
  const initialScopes = { metrics: 'view', plans: 'apply', workouts: 'apply' };
  const connection = (await call('u_lea', 'POST', '/api/sharing/connect', { code, scopes: initialScopes, consent, lang: 'de' })).body;
  assert.equal((await call('u_marco', 'POST', '/api/trainer/requests/answer', { id: connection.id, accept: true })).status, 200);
  const send = (ops, message) => call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops, message });
  const sharing = (workouts, plans) => call('u_lea', 'POST', '/api/sharing/update',
    { id: connection.id, consent, scopes: { metrics: 'view', plans, workouts } });
  const detail = () => call('u_marco', 'GET', '/api/trainer/member?id=u_lea');
  const inbox = () => call('u_lea', 'GET', '/api/sharing/inbox').then(r => r.body);
  const comment = () => call('u_marco', 'POST', '/api/trainer/comment', { memberId: 'u_lea', workoutId: 'w1', text: 'Feedback sobre a sessão' });

  const plan = day => ({ op: 'week.set', day, ids: ['r1'] });
  const workout = (id, name) => ({ op: 'workout.edit', id, name });
  const planChange = (await send([plan(1)])).body.undoId;
  const workoutChange = (await send([workout('w1', 'Sessão corrigida')])).body.undoId;
  const mixedChange = (await send([plan(2), workout('w0', 'Sessão corrigida com plano')])).body.undoId;
  const commentId = (await comment()).body.id;
  assert.ok(planChange && workoutChange && mixedChange && commentId);
  assert.equal((await sharing('suggest', 'suggest')).status, 200);
  const planSuggestion = (await send([plan(3)])).body.suggestionId;
  const workoutSuggestion = (await send([workout('w1', 'Correção sugerida')], 'Comentário privado do treino')).body.suggestionId;
  const mixedSuggestion = (await send([plan(4), workout('w0', 'Correção sugerida com plano')])).body.suggestionId;
  assert.ok(planSuggestion && workoutSuggestion && mixedSuggestion);

  const before = (await detail()).body;
  assert.deepEqual(before.changes.map(row => row.id), [planChange, workoutChange, mixedChange]);
  assert.deepEqual(before.suggestions.map(row => row.id), [planSuggestion, workoutSuggestion, mixedSuggestion]);
  assert.deepEqual(before.comments.map(row => row.id), [commentId]);
  assert.equal(before.pending, 3);
  assert.equal((await sharing('off', 'suggest')).status, 200);

  const restricted = await detail();
  assert.equal(restricted.status, 200);
  assert.deepEqual(restricted.body.shared.sort(), ['metrics', 'plans']);
  assert.equal(restricted.body.workouts, undefined);
  assert.deepEqual(restricted.body.comments, []);
  assert.deepEqual(restricted.body.changes, before.changes.filter(row => row.id === planChange));
  assert.deepEqual(restricted.body.suggestions, before.suggestions.filter(row => row.id === planSuggestion));
  assert.equal(restricted.body.pending, 1);
  const list = (await call('u_marco', 'GET', '/api/trainer/members')).body;
  assert.deepEqual(list.members.find(row => row.member.id === 'u_lea').summary.flags.find(flag => flag.kind === 'pending'),
    { kind: 'pending', n: 1 });
  assert.equal((await comment()).status, 403);
  assert.equal((await send([workout('w1', 'Correção sem acesso')])).status, 403);

  const history = await inbox();
  for (const id of [commentId, planSuggestion, workoutSuggestion, mixedSuggestion]) assert.ok(history.items.some(row => row.id === id));
  for (const id of [planChange, workoutChange, mixedChange]) assert.equal(history.undo.find(row => row.id === id)?.canUndo, true);
  assert.equal(state('u_lea').workouts.find(w => w.id === 'w1').name, 'Sessão corrigida');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: workoutChange })).status, 200);
  assert.equal(state('u_lea').workouts.find(w => w.id === 'w1').name, 'Push A');
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: planSuggestion, accept: true })).status, 200);
  assert.deepEqual(state('u_lea').week['3'], ['r1']);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: mixedSuggestion, accept: true })).status, 410);
  assert.equal(state('u_lea').week['4'], undefined);
});

test('moving a routine protects both days against newer student edits and keeps Undo', async t => {
  const routines = ['r1', 'r2', 'r3', 0, '0'].map(id => ({ id, name: String(id), ex: [{ id: 'bench' }] }));
  const h = await start(t, {}, { routines, week: { 1: 'r1', 3: ['r2'], 5: ['r3'], 6: [0] } });
  const { call, state } = h;
  const { conn, consent } = await connected(h, { plans: 'apply' });
  const send = ops => call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops });
  const inbox = () => call('u_lea', 'GET', '/api/sharing/inbox').then(r => r.body);
  const planner = (await call('u_marco', 'GET', '/api/trainer/member?id=u_lea')).body.plans.week;
  const student = (await call('u_lea', 'GET', '/api/data')).body;
  assert.equal((await call('u_lea', 'PUT', '/api/data', { baseRev: student.rev,
    state: { ...student.state, week: { ...student.state.week, 3: ['r3', 'r2'], 6: ['0'] } } })).status, 200);

  const move = ids => [{ op: 'week.set', day: 1, expectedIds: [].concat(planner['1']), ids: [] },
    { op: 'week.set', day: 3, expectedIds: ids, ids: [...ids, 'r1'] }];
  const before = state('u_lea');
  const beforeUndo = (await inbox()).undo;
  const stale = await send(move(planner['3']));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'week-changed');
  const staleTyped = await send([{ op: 'week.set', day: 6, expectedIds: planner['6'], ids: [] }]);
  assert.equal(staleTyped.status, 409);
  assert.equal(staleTyped.body.code, 'week-changed');
  assert.deepEqual(state('u_lea'), before);
  assert.deepEqual((await inbox()).undo, beforeUndo);

  const moved = await send(move(before.week['3']));
  assert.equal(moved.status, 200);
  assert.equal(moved.body.applied, 2);
  assert.deepEqual(state('u_lea').week, { 3: ['r3', 'r2', 'r1'], 5: ['r3'], 6: ['0'] });
  const undo = (await inbox()).undo.find(row => row.id === moved.body.undoId);
  assert.deepEqual(undo.summary.map(row => row.week), [
    { before: ['r1'], after: [] }, { before: ['r3', 'r2'], after: ['r3', 'r2', 'r1'] },
  ]);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: moved.body.undoId })).status, 200);
  assert.deepEqual(state('u_lea').week, before.week);

  assert.equal((await send([{ op: 'week.set', day: 3, ids: ['r2'] }])).status, 200);
  assert.deepEqual(state('u_lea').week['3'], ['r2']);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, consent, scopes: { plans: 'view' } })).status, 200);
  assert.equal((await send(move(['r3', 'r2']))).status, 403);
  assert.deepEqual(state('u_lea').week['3'], ['r2']);
});

test('a stale schedule suggestion fails before other operations apply and is checked again when accepted', async t => {
  const routines = ['r1', 'r2', 'r3'].map(id => ({ id, name: id, ex: [{ id: 'bench' }] }));
  const h = await start(t, {}, { routines, week: { 1: 'r1', 3: ['r2'], 5: ['r3'] } });
  const { call, state } = h;
  await connected(h, { plans: 'suggest', bodyweight: 'apply' });
  const send = ops => call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops });
  const inbox = () => call('u_lea', 'GET', '/api/sharing/inbox').then(r => r.body);
  const move = ids => [{ op: 'week.set', day: 1, expectedIds: ['r1'], ids: [] },
    { op: 'week.set', day: 3, expectedIds: ids, ids: [...ids, 'r1'] }];

  const before = state('u_lea');
  const beforeHistory = await inbox();
  const staleMixed = await send([{ op: 'bodyweight.put', d: today, w: 68 }, ...move(['r3'])]);
  assert.equal(staleMixed.status, 409);
  assert.equal(staleMixed.body.code, 'week-changed');
  assert.deepEqual(state('u_lea'), before);
  assert.deepEqual(await inbox(), beforeHistory);

  const proposal = await send(move(['r2']));
  assert.equal(proposal.status, 200);
  assert.equal(proposal.body.suggested, 2);
  const student = (await call('u_lea', 'GET', '/api/data')).body;
  assert.equal((await call('u_lea', 'PUT', '/api/data', { baseRev: student.rev,
    state: { ...student.state, week: { ...student.state.week, 3: ['r3', 'r2'] } } })).status, 200);
  const studentEdit = state('u_lea');
  const accept = id => call('u_lea', 'POST', '/api/sharing/inbox/answer', { id, accept: true });
  const staleAcceptance = await accept(proposal.body.suggestionId);
  assert.equal(staleAcceptance.status, 409);
  assert.equal(staleAcceptance.body.code, 'week-changed');
  assert.equal(staleAcceptance.body.status, 'expired');
  assert.deepEqual(state('u_lea'), studentEdit);
  const history = await inbox();
  assert.deepEqual(history.undo, beforeHistory.undo);
  const expired = history.items.find(row => row.id === proposal.body.suggestionId);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.seen, true);
  const repeated = await accept(proposal.body.suggestionId);
  assert.equal(repeated.status, 410);
  assert.equal(repeated.body.status, 'expired');
  const detail = (await call('u_marco', 'GET', '/api/trainer/member?id=u_lea')).body;
  assert.equal(detail.pending, 0);
  assert.equal(detail.suggestions.find(row => row.id === proposal.body.suggestionId).status, 'expired');

  const updated = await send(move(studentEdit.week['3']));
  assert.equal((await accept(updated.body.suggestionId)).status, 200);
  assert.deepEqual(state('u_lea').week, { 3: ['r3', 'r2', 'r1'], 5: ['r3'] });
});

test('only modern week suggestions preview the routine names before and after for the member and their trainer', async t => {
  const routines = [{ id: 'private-r1', name: 'Push A', ex: [] }, { id: 'private-r2', name: 'Pull B', ex: [] },
    { id: 'private-unlabeled', name: '', ex: [] }];
  const h = await start(t, {}, { routines, week: { 1: 'private-r1', 2: ['missing-routine', 'private-r2'] } });
  const { call, state } = h;
  await connected(h, { plans: 'suggest' });
  const send = op => call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', ...op }] });
  const newer = (await send({ day: 2, expectedIds: ['missing-routine', 'private-r2'], ids: ['private-r1', 'private-unlabeled'] })).body.suggestionId;
  const legacy = (await send({ day: 1, ids: ['private-r2'] })).body.suggestionId;
  const dayOff = (await send({ day: 1, expectedIds: ['private-r1'], ids: [] })).body.suggestionId;
  const inbox = async uid => (await call(uid, 'GET', '/api/sharing/inbox')).body;
  const item = (history, id) => history.items.find(row => row.id === id);
  const history = await inbox('u_lea');
  const summary = { kind: 'week.set', day: 2, name: 'Push A', week: { before: ['', 'Pull B'], after: ['Push A', ''] } };
  assert.deepEqual(item(history, newer).summary, [summary]);
  assert.equal(item(history, newer).ops, undefined);
  assert.deepEqual(item(history, legacy).summary, [{ kind: 'week.set', day: 1, name: 'Pull B' }]);
  assert.deepEqual(item(history, dayOff).summary, [{ kind: 'week.set', day: 1, name: '', week: { before: ['Push A'], after: [] } }]);
  assert.deepEqual((await inbox('u_tim')).items, []);
  assert.equal((await call('u_tim', 'GET', '/api/trainer/member?id=u_lea')).status, 404);
  const lead = await call('u_lena', 'GET', '/api/trainer/member?id=u_lea');
  assert.equal(lead.status, 200);
  assert.equal(lead.body.levels.plans, 'view');
  assert.deepEqual(lead.body.suggestions, []);
  const detail = (await call('u_marco', 'GET', '/api/trainer/member?id=u_lea')).body;
  assert.deepEqual(detail.suggestions.find(row => row.id === newer).summary, [summary]);

  const before = state('u_lea');
  const answer = (id, accept) => call('u_lea', 'POST', '/api/sharing/inbox/answer', { id, accept });
  assert.equal((await answer(dayOff, false)).body.status, 'declined');
  assert.deepEqual(state('u_lea'), before);
  assert.equal((await answer(newer, true)).body.status, 'accepted');
  assert.deepEqual(state('u_lea').week['2'], ['private-r1', 'private-unlabeled']);
  const after = await inbox('u_lea');
  assert.deepEqual(item(after, newer).summary, [summary]);
  assert.deepEqual(after.undo[0].summary, [summary]);
  assert.equal((await answer(legacy, true)).body.status, 'accepted');
  assert.deepEqual((await inbox('u_lea')).undo[0].summary, [{ kind: 'week.set', day: 1, name: 'Pull B' }]);
});

test('only a missing routine from a modern week operation expires a suggestion on no-routine', async t => {
  const routines = ['r1', 'r2'].map(id => ({ id, name: id, ex: [] }));
  const h = await start(t, {}, { routines, week: {} });
  const { call, state } = h;
  await connected(h, { plans: 'suggest' });
  const send = async ops => (await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops })).body.suggestionId;
  const modern = { op: 'week.set', day: 4, ids: ['r2'], expectedIds: [] };
  const ids = await Promise.all([
    send([modern]),
    send([{ op: 'week.set', day: 5, ids: ['r2'] }]),
    send([{ op: 'routine.remove', id: 'r2' }, { ...modern, ids: ['r1'] }]),
  ]);
  assert.ok(ids.every(Boolean));
  const student = (await call('u_lea', 'GET', '/api/data')).body;
  assert.equal((await call('u_lea', 'PUT', '/api/data', { baseRev: student.rev,
    state: { ...student.state, routines: routines.slice(0, 1) } })).status, 200);
  const before = state('u_lea');
  for (const id of ids) {
    const answer = await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id, accept: true });
    assert.equal(answer.status, 404);
    assert.equal(answer.body.code, 'no-routine');
    assert.equal(answer.body.status, id === ids[0] ? 'expired' : undefined);
  }
  const { items, undo } = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  assert.deepEqual(ids.map(id => items.find(row => row.id === id).status), ['expired', 'open', 'open']);
  assert.deepEqual(undo, []);
  assert.deepEqual(state('u_lea'), before);
});

test('only the author with current suggestion permission can withdraw without changing the plan or Undo', async t => {
  const h = await start(t);
  const { call, state } = h;
  const { gym, conn, consent } = await connected(h, { plans: 'suggest', metrics: 'view' });
  assert.equal((await call('u_admin', 'POST', '/api/admin/gyms/staff', { gymId: gym.id, userId: 'u_tim', role: 'trainer' })).status, 200);
  const { code } = (await call('u_tim', 'POST', '/api/trainer/codes', { gymId: gym.id })).body;
  const preview = (await call('u_lea', 'POST', '/api/sharing/code', { code })).body;
  const colleague = (await call('u_lea', 'POST', '/api/sharing/connect', { code, scopes: { plans: 'suggest' }, consent: preview.consent })).body;
  assert.equal((await call('u_tim', 'POST', '/api/trainer/requests/answer', { id: colleague.id, accept: true })).status, 200);
  const send = async day => {
    const response = await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', day, ids: ['r1'], expectedIds: [] }] });
    assert.equal(response.status, 200);
    return response.body.suggestionId;
  };
  const id = await send(1);
  const withdraw = (uid, item = id, memberId = 'u_lea') => call(uid, 'POST', '/api/trainer/suggestion/withdraw', { memberId, id: item });
  const detail = async uid => (await call(uid, 'GET', '/api/trainer/member?id=u_lea')).body;
  const inbox = async () => (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  const answer = (id, accept) => call('u_lea', 'POST', '/api/sharing/inbox/answer', { id, accept });
  const before = state('u_lea');
  const initial = await inbox();
  const missing = await withdraw('u_marco', 'i_unknown');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'no-item');
  assert.equal((await withdraw(null)).status, 401);
  assert.equal((await detail('u_marco')).suggestions[0].canWithdraw, true);
  assert.equal((await detail('u_tim')).levels.plans, 'suggest');
  assert.equal((await detail('u_lena')).levels.plans, 'view');
  for (const uid of ['u_tim', 'u_lena', 'u_admin', 'u_lea']) assert.deepEqual(await withdraw(uid), missing);
  assert.deepEqual(await withdraw('u_marco', id, 'u_tim'), missing);

  const share = scopes => call('u_lea', 'POST', '/api/sharing/update', { id: conn.id, scopes, consent });
  assert.equal((await share({ plans: 'view', metrics: 'view' })).status, 200);
  assert.deepEqual(await withdraw('u_marco'), missing);
  assert.equal((await detail('u_marco')).suggestions[0].canWithdraw, undefined);
  assert.equal((await share({ plans: 'off', metrics: 'view' })).status, 200);
  assert.deepEqual(await withdraw('u_marco'), missing);
  assert.deepEqual((await detail('u_marco')).suggestions, []);
  assert.equal((await inbox()).items.find(item => item.id === id).status, 'open');
  assert.equal((await share({ plans: 'suggest', metrics: 'view' })).status, 200);
  const pending = await inbox();

  const withdrawn = { status: 200, body: { ok: true, status: 'withdrawn' } };
  assert.deepEqual(await withdraw('u_marco'), withdrawn);
  assert.deepEqual(await withdraw('u_marco'), withdrawn);
  const history = await inbox();
  const item = history.items.find(row => row.id === id);
  assert.equal(item.status, 'withdrawn');
  assert.equal(item.seen, true);
  assert.equal(Number.isFinite(item.answeredAt), true);
  assert.equal(history.unseen, pending.unseen - 1);
  assert.deepEqual(history.undo, initial.undo);
  assert.deepEqual(state('u_lea'), before);
  const trainer = await detail('u_marco');
  assert.equal(trainer.pending, 0);
  assert.equal(trainer.suggestions.find(row => row.id === id).status, 'withdrawn');
  assert.equal(trainer.suggestions.find(row => row.id === id).canWithdraw, undefined);
  const events = (await call('u_lea', 'GET', '/api/sharing/log')).body.log.filter(row => row.ev === 'suggest.withdraw');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].actor, { kind: 'trainer', id: 'u_marco', name: 'Marco' });
  assert.equal(events[0].msg, undefined);
  const tooLate = await answer(id, true);
  assert.equal(tooLate.status, 410);
  assert.equal(tooLate.body.code, 'not-open');
  assert.equal(tooLate.body.status, 'withdrawn');

  for (const [day, take, status] of [[2, true, 'accepted'], [3, false, 'declined']]) {
    const decided = await send(day);
    assert.equal((await answer(decided, take)).body.status, status);
    const conflict = await withdraw('u_marco', decided);
    assert.equal(conflict.status, 410);
    assert.equal(conflict.body.code, 'not-open');
    assert.equal(conflict.body.status, status);
  }
  assert.deepEqual(state('u_lea').week, { 2: ['r1'] });
  assert.equal((await inbox()).undo.length, initial.undo.length + 1);
  assert.equal((await call('u_marco', 'POST', '/api/trainer/disconnect', { id: conn.id })).status, 200);
  assert.deepEqual(await withdraw('u_marco'), missing);
});

test('accepting and withdrawing the same suggestion concurrently produces exactly one outcome', async t => {
  const h = await start(t);
  const { call, state } = h;
  await connected(h, { plans: 'suggest' });
  const proposal = await call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [{ op: 'week.set', day: 1, ids: ['r1'], expectedIds: [] }] });
  assert.equal(proposal.status, 200);
  const id = proposal.body.suggestionId;
  const before = state('u_lea');
  const [answer, withdrawal] = await Promise.all([
    call('u_lea', 'POST', '/api/sharing/inbox/answer', { id, accept: true }),
    call('u_marco', 'POST', '/api/trainer/suggestion/withdraw', { memberId: 'u_lea', id }),
  ]);
  const accepted = answer.status === 200;
  const status = accepted ? 'accepted' : 'withdrawn';
  const [winner, loser] = accepted ? [answer, withdrawal] : [withdrawal, answer];
  assert.equal(winner.status, 200);
  assert.equal(winner.body.status, status);
  assert.equal(loser.status, 410);
  assert.equal(loser.body.code, 'not-open');
  assert.equal(loser.body.status, status);

  const after = state('u_lea');
  const inbox = (await call('u_lea', 'GET', '/api/sharing/inbox')).body;
  assert.equal(inbox.items.find(item => item.id === id).status, status);
  assert.equal(inbox.undo.length, accepted ? 1 : 0);
  assert.deepEqual(after.week, accepted ? { 1: ['r1'] } : before.week);
  assert.equal(after._rev, before._rev + Number(accepted));
  const events = (await call('u_lea', 'GET', '/api/sharing/log')).body.log
    .filter(item => ['suggest.withdraw', 'suggest.accept'].includes(item.ev));
  assert.deepEqual(events.map(item => item.ev), [accepted ? 'suggest.accept' : 'suggest.withdraw']);
});

test('the pilot Free limit applies to personal trainer writes and suggestion acceptance', async t => {
  const h = await start(t, {
    BUDBOOST_APP_ACCESS_PILOT: '1', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'u_lea',
    ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX: '0',
  }, { workouts: [{
    id: 'w1', d: today, name: 'Treino',
    entries: [
      { id: 1019, sets: [{ w: 10, r: 8, done: true }] },
      { id: 'bench', sets: [{ w: 10, r: 8, done: true }] },
      { id: 'curl', sets: [{ w: 10, r: 8, done: false }] },
    ],
  }] });
  const { call } = h;
  const { conn, consent } = await connected(h, { workouts: 'apply' });
  const run = op => call('u_marco', 'POST', '/api/trainer/ops', { memberId: 'u_lea', ops: [op] });
  const inbox = () => call('u_lea', 'GET', '/api/sharing/inbox').then(res => res.body);
  const original = h.state('u_lea');
  const before = await inbox();
  const add = { op: 'workout.add', workout: {
    d: today, entries: [{ id: 'curl', sets: [{ w: 10, r: 8 }] }],
  } };
  const complete = { op: 'workout.edit', id: 'w1', sets: [{ e: 2, s: 0, ex: 'curl', done: true }] };
  const problem = {
    error: 'Limite de exercícios do plano atingido.',
    code: 'workout-daily-limit',
    conflicts: [{ date: today, count: 3, limit: 2, addedExerciseIds: ['curl'] }],
  };
  for (const op of [add, complete]) {
    const response = await run(op);
    assert.equal(response.status, 422);
    assert.deepEqual(response.body, problem);
    assert.deepEqual(h.state('u_lea'), original);
    assert.deepEqual((await inbox()).undo, before.undo);
    assert.deepEqual((await inbox()).items, before.items);
  }

  const alreadyCounted = { ...add, workout: { ...add.workout, entries: [{ id: '3841', sets: [{ w: 10, r: 8 }] }] } };
  const accepted = await run(alreadyCounted);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.applied, 1);
  const after = h.state('u_lea');
  assert.equal(after._rev, original._rev + 1);
  assert.equal(after.workouts.length, 2);
  assert.equal((await inbox()).undo.length, before.undo.length + 1);

  assert.equal((await call('u_lea', 'POST', '/api/sharing/update', {
    id: conn.id, scopes: { workouts: 'suggest' }, consent,
  })).status, 200);
  const suggestion = (await run(complete)).body;
  assert.equal(suggestion.suggested, 1);
  const pending = await inbox();
  const attempt = await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: suggestion.suggestionId, accept: true });
  assert.equal(attempt.status, 422);
  assert.deepEqual(attempt.body, problem);
  assert.deepEqual(h.state('u_lea'), after);
  assert.deepEqual((await inbox()).undo, pending.undo);
  assert.equal((await inbox()).items.find(item => item.id === suggestion.suggestionId).status, 'open');
  const undo = pending.undo.find(item => item.id === accepted.body.undoId);
  assert.ok(undo);
  assert.equal((await call('u_lea', 'POST', '/api/sharing/undo', { id: undo.id })).status, 200);
  assert.equal(h.state('u_lea').workouts.length, original.workouts.length);
});

test('an offer to stay privately lapses once the trainer may no longer train freely', async t => {
  const h = await start(t);
  const { call } = h;
  const { gym } = await connected(h, { metrics: 'view' });
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: true });
  await call('u_lena', 'POST', '/api/gym/staff', { gymId: gym.id, user: 'u_marco', on: false });
  const offer = (await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.kind === 'offer');
  assert.ok(offer);
  await call('u_admin', 'POST', '/api/admin/user/trainer', { id: 'u_marco', free: false });
  const sharing = (await call('u_lea', 'GET', '/api/sharing')).body;
  const r = await call('u_lea', 'POST', '/api/sharing/inbox/answer', { id: offer.id, accept: true, consent: sharing.consent });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'not-free');
  assert.equal((await call('u_lea', 'GET', '/api/sharing/inbox')).body.items.find(i => i.id === offer.id).status, 'lapsed');
  assert.equal((await call('u_lea', 'GET', '/api/sharing')).body.grants?.some?.(g => !g.gym && g.status === 'active') ?? false, false);
});
