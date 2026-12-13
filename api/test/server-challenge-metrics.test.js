import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

const ORIGIN = 'https://budboost.test';
const METRICS = '/api/admin/challenge-metrics';
const DAY = 86_400_000;
const member = letter => `private-member-${letter}`;
const token = n => String(n).padStart(22, '0');
const day = at => new Date(at).toISOString().slice(0, 10);

function seed(dir, secret, now, { sparse, corrupt }) {
  const ids = (sparse ? ['a', 'b'] : ['a', 'b', 'c']).map(member);
  const users = ids.map((id, i) => ({ id, name: `Private Name ${i}` }));
  users.push({ id: 'owner', name: 'Private Owner', owner: true, admin: true },
    { id: 'admin', name: 'Private Admin', admin: true });
  const start = now - 30 * DAY;
  const end = now - 20 * DAY;
  const at = now - 25 * DAY;
  const group = (n, collectiveGoalDays, checkins = []) => ({
    id: token(100 + n), title: `Private group ${n}`, organizerId: member('a'), startDate: day(start), endDate: day(end),
    timeZone: 'America/Sao_Paulo', createdAt: start, collectiveGoalDays,
    members: ids.map(userId => ({ userId, joinedAt: start })), checkins,
  });
  const checkin = (n, who, status, details = {}) => ({
    id: token(n), userId: member(who), createdAt: at, day: day(at), status, shareWithGroup: false,
    bytes: 57, reason: status === 'rejected' ? 'Private rejection reason' : null, ...details,
  });
  const thread = (n, who, replies) => ({
    shareWithGroup: true,
    comments: [who, ...replies].map((account, index) => ({
      id: token(n + index), ...(index > 0 ? { parentId: token(n) } : {}),
      userId: member(account), text: 'Private comment body', createdAt: at + index,
    })),
    reactions: replies.map(account => ({ userId: member(account), reaction: 'cheer' })),
  });
  const groups = sparse ? [group(1, 1, [checkin(1, 'a', 'approved')])] : [
    group(1, 2, [
      checkin(1, 'a', 'approved', thread(200, 'a', ['b', 'c'])), checkin(2, 'b', 'approved'), checkin(3, 'c', 'rejected'),
    ]),
    group(2, 4, [checkin(4, 'c', 'approved', thread(210, 'c', ['a'])), checkin(5, 'a', 'rejected')]),
    group(3, 3, [checkin(6, 'b', 'rejected')]),
  ];
  const policies = ids.map((userId, index) => ({
    userId, challengeId: groups[0].id, delivery: 'off', readThrough: 0, seen: [], shared: [], pushCursor: 0,
    newsMutes: [{ userId: ids[(index + 1) % ids.length], muted: true, since: 0 }],
  }));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  fs.mkdirSync(path.join(dir, 'challenges'));
  fs.writeFileSync(path.join(dir, 'challenges', 'state.json'), corrupt === 'groups' ? '{' : JSON.stringify({ version: 1, groups }));
  fs.writeFileSync(path.join(dir, 'challenges', 'activity-alerts.json'), corrupt === 'alerts' ? '{' :
    JSON.stringify({ version: 1, seq: 0, events: [], policies }));
}

async function server(t, { disabled, ...fixture } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-challenge-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const now = Date.now();
  seed(dir, secret, now, fixture);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', FIRST_USER_ADMIN: '0',
      GROUP_CHALLENGES: disabled ? '0' : '1', ADMIN_UIDS: '', ADMIN_DATA_VIEW: '0', ALLOW_GUEST: '0',
      BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0' },
  });
  let log = '';
  child.stdout.on('data', chunk => log += chunk);
  child.stderr.on('data', chunk => log += chunk);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await boundPort(child, () => log);
  return async (uid, route = METRICS, body) => {
    const headers = { Origin: ORIGIN };
    if (uid) {
      const claim = `${uid}:${now + DAY}:0`;
      headers.Cookie = `__Host-gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
    }
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
    return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
  };
}

test('challenge metrics expose the current aggregates only to the owner and reflect a withdrawal', async t => {
  const request = await server(t);
  assert.equal((await request()).status, 401);
  assert.equal((await request(member('a'))).status, 403);
  assert.equal((await request('admin')).status, 403);
  const report = await request('owner');
  assert.equal(report.status, 200);
  assert.equal(report.cache, 'no-store');
  const { generatedAt, ...metrics } = report.body;
  assert.ok(Number.isSafeInteger(generatedAt));
  assert.deepEqual(metrics, {
    participation: { memberships: 9, joinedByInvite: 6, withApprovedCheckin: 3 },
    completion: { eligible: 3, reached: 1 },
    rejectedPhotos: 3,
    engagement: { replies: 3, encouragements: 3, peopleWithMutes: 3 },
    returnAfterNotice: null,
  });
  const target = await request('owner', `${METRICS}?challengeId=${token(101)}&userId=${member('c')}`);
  assert.equal(target.status, 200);
  assert.deepEqual({ ...target.body, generatedAt }, report.body);
  assert.equal((await request(member('c'), '/api/challenges/withdraw', { id: token(101), checkinId: token(3) })).status, 200);
  const updated = await request('owner');
  assert.equal(updated.status, 200);
  assert.deepEqual({ ...updated.body, generatedAt }, { ...report.body, rejectedPhotos: null });
});

test('the challenge metrics endpoint hides small samples and checks ownership before the feature flag', async t => {
  const request = await server(t, { sparse: true });
  const report = await request('owner');
  assert.equal(report.status, 200);
  const { generatedAt, ...metrics } = report.body;
  assert.ok(Number.isSafeInteger(generatedAt));
  assert.deepEqual(metrics, { participation: null, completion: null, rejectedPhotos: null,
    engagement: { replies: null, encouragements: null, peopleWithMutes: null }, returnAfterNotice: null });
  const disabled = await server(t, { disabled: true });
  assert.equal((await disabled('admin')).status, 403);
  assert.equal((await disabled('owner')).status, 404);
});

for (const corrupt of ['groups', 'alerts']) {
  test(`an unavailable ${corrupt} store yields 503 instead of a misleading snapshot`, async t => {
    const request = await server(t, { corrupt });
    const report = await request('owner');
    assert.equal(report.status, 503);
    assert.equal(report.body.code, 'challenge-storage');
    assert.equal(report.cache, 'no-store');
  });
}
