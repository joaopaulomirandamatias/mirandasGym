import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';

const group = 'group-fixture';
const item = 'approved-checkin';
const testDay = '2026-12-05';
const members = new Set(['ana', 'bia', 'caio']);
const at = hhmm => Date.parse(`${testDay}T${hhmm}:00Z`);

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-alerts-'));
  const users = new Set(members);
  const following = new Set(['bia:ana']);
  const withdrawn = new Set();
  const earned = new Map([['ana', ['days7']]]);
  const profile = new Map();
  const preferred = new Map([['bia', 'browser-bia'], ['ana', 'browser-ana']]);
  const sends = [];
  let app;
  let now = at('16:00');
  let enabled = true;
  let failPush = false;
  const acl = {
    context({ challengeId, viewerId }) {
      return challengeId === group && users.has(viewerId)
        ? { id: group, title: 'Grupo QA', timeZone: 'UTC', achievements: earned.get(viewerId) ?? [] } : null;
    },
    canSee({ challengeId, viewerId, authorId, checkinId, commentId, reactionUserId, followingOnly }) {
      return challengeId === group && users.has(viewerId) && users.has(authorId) &&
        ![checkinId, commentId, reactionUserId].filter(Boolean).some(id => withdrawn.has(id)) &&
        (!followingOnly || following.has(`${viewerId}:${authorId}`));
    },
    audience({ challengeId, authorId }) {
      return challengeId === group ? [...users].filter(uid => following.has(`${uid}:${authorId}`)) : [];
    }
  };
  function restart() {
    app?.stop();
    app = createChallengeAlerts({
      dataDir, social: acl, now: () => now, enabled: () => enabled,
      readSession: req => req.headers.authorization && { id: req.headers.authorization },
      json(res, status, value, headers) {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(value));
      },
      async readBody(req) {
        let text = '';
        for await (const chunk of req) text += chunk;
        if (req.headers['x-revoke']) delete req.headers.authorization;
        return JSON.parse(text);
      },
      userById: uid => users.has(uid) ? { id: uid, name: uid.toUpperCase() } : null,
      readState: uid => profile.get(uid),
      browserTarget: uid => preferred.get(uid),
      async sendPush(uid, payload, target, ttl) {
        sends.push({ uid, payload, target, ttl });
        if (failPush) throw new Error('ambiguous-provider-result');
      },
      onError(error) { assert.fail(error); }
    });
  }
  restart();
  const server = createServer(async (req, res) => {
    const route = `${req.method} ${new URL(req.url, 'http://localhost').pathname}`;
    await app.routes[route](req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.stop();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  async function call(suffix = '', { uid = 'bia', body, method, params, headers } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/challenges/alerts${suffix}` +
      (body ? '' : '?' + new URLSearchParams({ id: group, ...params })), {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...(uid ? { Authorization: uid } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify({ id: group, ...body }) } : {})
    });
    return { status: res.status, data: await res.json() };
  }
  return {
    acl, call, dataDir, following, profile, preferred, restart, sends, withdrawn, earned,
    advance(hhmm) { now = at(hhmm); },
    toggle(mode) { enabled = mode; },
    failPush() { failPush = true; },
    tick: () => app.tick(),
    remove: uid => app.removeUser(uid),
    record(id, data = {}) {
      app.record({ id, kind: 'checkin-approved', challengeId: group, actorId: 'ana',
        ownerId: 'ana', checkinId: item, createdAt: now, ...data });
    },
  };
}

test('inbox checks membership and authorization when reading and when opening an item', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('', { uid: null })).status, 401);
  assert.equal((await f.call('', { uid: 'visitor' })).status, 404);
  f.record('approval');
  f.record('approval');
  const response = await f.call();
  assert.equal(response.data.delivery, 'off');
  assert.equal(response.data.unreadCount, 1);
  assert.deepEqual(response.data.items.map(({ actor, checkinId }) => ({ actor, checkinId })), [{ actor: 'ANA', checkinId: item }]);
  assert.equal((await f.call('', { uid: 'caio' })).data.items.length, 0);
  assert.equal((await f.call('', { uid: 'ana' })).data.items.length, 0);
  assert.equal((await f.call('/read', { body: { alertId: response.data.items[0].id }, headers: { 'x-revoke': '1' } })).status, 401);
  assert.equal((await f.call('/read', { body: { alertId: response.data.items[0].id } })).status, 200);
  f.restart();
  assert.equal((await f.call()).data.unreadCount, 0);
  f.withdrawn.add(item);
  assert.equal((await f.call()).data.items.length, 0);
  assert.equal((await f.call('/read', { body: { alertId: response.data.items[0].id } })).status, 404);
});

test('reactions group for the owner, and removed comments and reactions stop appearing', async t => {
  const f = await fixture(t);
  const from = actorId => ({ kind: 'reaction', actorId, ownerId: 'ana' });
  f.record('reaction-one', from('bia'));
  f.record('reaction-two', from('caio'));
  f.record('comment', { kind: 'comment', actorId: 'caio', ownerId: 'ana', commentId: 'some-comment' });
  const response = await f.call('', { uid: 'ana' });
  assert.equal(response.data.unreadCount, 2);
  assert.equal(response.data.items.filter(row => row.kind === 'reaction').length, 1);
  assert.equal((await f.call()).data.items.length, 0);
  const reaction = response.data.items.find(row => row.kind === 'reaction');
  await f.call('/read', { uid: 'ana', body: { alertId: reaction.id } });
  f.withdrawn.add('some-comment');
  f.withdrawn.add('caio');
  const after = await f.call('', { uid: 'ana' });
  assert.equal(after.data.items.length, 1);
  assert.equal(after.data.items[0].read, true);
});

test('only an earned milestone can be shared, and sharing is explicit and idempotent', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.call('', { uid: 'ana' })).data.achievements, [{ key: 'days7', label: '7 dias de treino', shared: false }]);
  assert.equal((await f.call('/share', { uid: 'ana', body: { achievement: {} } })).status, 400);
  assert.equal((await f.call('/share', { uid: 'ana', body: { achievement: 'hours10' } })).status, 409);
  assert.equal((await f.call()).data.items.length, 0);
  const share = () => f.call('/share', { uid: 'ana', body: { achievement: 'days7' } });
  assert.equal((await share()).data.achievements[0].shared, true);
  f.restart();
  assert.equal((await share()).status, 200);
  const list = (await f.call()).data.items;
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'achievement');
  assert.equal(list[0].text, '7 dias de treino');
  assert.equal('checkinId' in list[0], false);
  f.following.clear();
  assert.equal((await f.call()).data.items.length, 0);
  f.following.add('bia:ana');
  f.earned.clear();
  assert.equal((await f.call()).data.items.length, 0);
});

test('daily push ignores old activity, honors pause and quiet hours, and keeps the inbox after transport failure', async t => {
  const f = await fixture(t);
  const preference = (uid, delivery) => f.call('/preference', { uid, method: 'PATCH', body: { delivery } });
  assert.equal((await preference('caio', 'daily')).status, 409);
  f.record('before-opt-in');
  assert.equal((await preference('bia', 'daily')).status, 200);
  await f.tick();
  f.advance('17:00');
  f.record('after-opt-in');
  f.profile.set('bia', { reminderPolicy: { pauseUntil: at('18:40'), quiet: { on: true, from: '18:35', to: '19:00', timeZone: 'UTC' } } });
  f.advance('18:01');
  await f.tick();
  f.advance('18:50');
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.advance('19:01');
  f.failPush();
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0], {
    uid: 'bia', target: 'browser-bia', ttl: 300,
    payload: { title: 'BudBoost', body: 'Seu resumo dos desafios está na caixa de avisos.', tag: 'budboost-challenge-group-fixture', challengeId: group }
  });
  f.restart();
  f.record('after-digest');
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal((await f.call()).data.items.length, 3);
});

test('immediate push honors browser changes and the quiet-hours TTL, and leave removes queued notices', async t => {
  const f = await fixture(t);
  await f.call('/preference', { method: 'PATCH', body: { delivery: 'immediate' } });
  f.record('push-first');
  f.preferred.delete('bia');
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.advance('18:58');
  f.preferred.set('bia', 'new-browser');
  f.profile.set('bia', { reminderPolicy: { quiet: { on: true, from: '19:00', to: '20:00', timeZone: 'UTC' } } });
  await f.tick();
  assert.equal(f.sends[0].target, 'new-browser');
  assert.equal(f.sends[0].ttl, 120);
  f.record('push-second');
  f.record('left-group', { kind: 'membership-removed', actorId: 'bia' });
  f.advance('20:05');
  await f.tick();
  assert.equal(f.sends.length, 1);
  const list = (await f.call()).data;
  assert.deepEqual(list.items, []);
  assert.equal(list.delivery, 'off');
  f.toggle(false);
  f.remove('bia');
  assert.equal((await f.call()).status, 404);
});
