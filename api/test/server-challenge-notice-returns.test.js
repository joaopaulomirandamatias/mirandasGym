import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { boundPort } from './helpers.mjs';

const DAY = 86_400_000;
const ORIGIN = 'https://budboost.test';
const OPENED_AT = Date.parse('2026-12-10T15:00:00Z');
const MEMBERS = ['ana', 'bia', 'caio', 'davi', 'eva', 'flavio', 'gabriela'];
const GROUP = 'grupo-homologacao';
const OTHER_GROUP = 'segundo-grupo';
const METRICS = '/api/admin/challenge-metrics';
const item = number => String(number).padStart(22, '0');

function testPhoto() {
  const chunk = (type, bytes = Buffer.alloc(0)) => {
    const content = Buffer.concat([Buffer.from(type), bytes]);
    const start = Buffer.alloc(4);
    const end = Buffer.alloc(4);
    start.writeUInt32BE(bytes.length);
    end.writeUInt32BE(crc32(content));
    return Buffer.concat([start, content, end]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 57, 29, 13, 255]))), chunk('IEND')]).toString('base64');
}

function seed(dir, secret) {
  fs.mkdirSync(path.join(dir, 'challenges'));
  const joinedAt = OPENED_AT - 2 * DAY;
  const previousDay = OPENED_AT - DAY;
  const users = [...MEMBERS, 'host'].map(id => ({ id, name: `Perfil fictício ${id}` }));
  users.push({ id: 'owner', name: 'Proprietária de teste', owner: true, admin: true });
  const group = { id: GROUP, title: 'Treino de teste', organizerId: 'host', createdAt: joinedAt,
    startDate: '2026-12-08', endDate: '2026-12-29', timeZone: 'America/Sao_Paulo',
    members: users.filter(user => user.id !== 'owner').map(({ id }) => ({ userId: id, joinedAt })), checkins: [] };
  const events = MEMBERS.map((userId, index) => {
    const checkinId = item(index + 1);
    const commentId = item(index + 20);
    group.checkins.push({ id: checkinId, userId, createdAt: previousDay, day: '2026-12-09', status: 'approved',
      shareWithGroup: true, bytes: 12, comments: [{ id: commentId, userId: 'host', text: 'Comentário fictício', createdAt: previousDay + 10 }] });
    return { id: item(index + 60), challengeId: GROUP, kind: 'comment', actorId: 'host', ownerId: userId,
      checkinId, commentId, noticeEpoch: 0, seq: index + 1, recipients: [userId], createdAt: previousDay + 10 };
  });
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dir, 'challenges', 'state.json'), JSON.stringify({ version: 1,
    groups: [group, { ...group, id: OTHER_GROUP, title: 'Outro desafio de teste', checkins: [] }] }));
  fs.writeFileSync(path.join(dir, 'challenges', 'activity-alerts.json'), JSON.stringify({ version: 1,
    seq: events.length, events, policies: [] }));
}

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-notice-return-'));
  const secret = randomBytes(32).toString('hex');
  seed(dir, secret);
  const file = path.join(dir, 'now.txt');
  const preload = path.join(dir, 'clock.mjs');
  const setTime = at => fs.writeFileSync(file, String(at));
  setTime(OPENED_AT);
  fs.writeFileSync(preload, "import { readFileSync } from 'node:fs';\nDate.now = () => Number(readFileSync(process.env.CHALLENGE_TEST_CLOCK, 'utf8'));\n");
  const child = spawn(process.execPath, ['--import', preload, 'server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CHALLENGE_TEST_CLOCK: file, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test',
      GROUP_CHALLENGES: '1', FIRST_USER_ADMIN: '0', ALLOW_GUEST: '0', ADMIN_UIDS: '', BUDDY_ENABLED: '0',
      BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0' },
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
  const request = async (uid, route, { body, status = 200 } = {}) => {
    const claim = `${uid}:${OPENED_AT + 25 * DAY}:0`;
    const headers = { Origin: ORIGIN, Cookie: `__Host-gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}` };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, `${route} ${JSON.stringify(data)}`);
    return data;
  };
  return { request, setTime };
}

test('the owner sees return after a complete window with an approved check-in in the same challenge', async t => {
  const { request, setTime } = await start(t);
  const metrics = async () => (await request('owner', METRICS)).returnAfterNotice;
  const inbox = `/api/challenges/alerts?id=${GROUP}`;
  const read = (uid, fields) => request(uid, '/api/challenges/alerts/read', { body: { id: GROUP, ...fields } });
  assert.equal(await metrics(), null);
  for (const [index, uid] of MEMBERS.entries()) {
    const response = await request(uid, inbox);
    const alertId = item(index + 60);
    assert.ok(response.items.some(entry => entry.id === alertId));
    await read(uid, { all: true });
    if (uid !== 'gabriela') {
      await read(uid, { alertId });
      await read(uid, { alertId });
    }
  }

  setTime(OPENED_AT + 60 * 60_000);
  const photo = testPhoto();
  for (const uid of MEMBERS) {
    const { rules } = await request(uid, '/api/community-rules');
    await request(uid, '/api/community-rules', { body: { v: rules.v, hash: rules.hash, accepted: true } });
    const id = uid === 'flavio' ? OTHER_GROUP : GROUP;
    const { checkin } = await request(uid, '/api/challenges/checkin', { status: 201, body: { id, photo, shareWithGroup: false } });
    if (uid === 'davi') continue;
    const rejected = uid === 'eva';
    await request('host', '/api/challenges/review', { body: { id, checkinId: checkin.id, status: rejected ? 'rejected' : 'approved',
      ...(rejected ? { reason: 'Foto fictícia rejeitada para teste' } : {}) } });
  }

  setTime(OPENED_AT + 7 * DAY - 1);
  assert.equal(await metrics(), null);
  setTime(OPENED_AT + 7 * DAY);
  assert.deepEqual(await metrics(), { eligible: 6, returned: 3 });

  await request('ana', '/api/challenges/relationship', { body: { id: GROUP, userId: 'host', operation: 'block' } });
  await request('ana', '/api/challenges/relationship', { body: { id: GROUP, userId: 'host', operation: 'unblock' } });
  assert.equal(await metrics(), null, 'two remaining returns are suppressed after block and unblock');
});
