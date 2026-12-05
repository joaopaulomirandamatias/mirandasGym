import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';
import { createChallengeRoutes } from '../challenges/routes.js';
import { createChallengeStore } from '../challenges/store.js';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-quick-reaction-'));
  const token = () => randomBytes(16).toString('base64url');
  const id = token();
  const checkinId = token();
  const now = () => Date.parse('2026-12-05T18:00:00Z');
  const users = new Map(['owner', 'member', 'outsider'].map(id => [id, { id, name: id }]));
  const sessions = new Map([['owner', 'owner'], ['phone', 'member'], ['browser', 'member'], ['outsider', 'outsider']]);
  createChallengeStore(dataDir, now).save({ id, title: 'Turma de testes', rules: 'Treinos em grupo', organizerId: 'owner',
    timeZone: 'UTC', startDate: '2026-12-01', endDate: '2026-12-31', members: [{ userId: 'owner' }, { userId: 'member' }],
    checkins: [{ id: checkinId, userId: 'owner', day: '2026-12-05', createdAt: now(), status: 'approved', shareWithGroup: true }] });
  const options = { dataDir, now, userById: userId => users.get(userId), readSession: req => users.get(sessions.get(req.session)),
    readState: () => null, readBody: req => req.body, json: (_res, status, data) => ({ status, data }) };
  const notices = [];
  const delivered = [];
  let app, alerts;
  function restart() {
    app?.stop();
    alerts?.stop();
    app = createChallengeRoutes({ ...options, onSocialEvent: event => {
      if (event.kind === 'reaction') notices.push(event);
      alerts.record(event);
    } });
    alerts = createChallengeAlerts({ ...options, social: app.social, browserTarget: userId => `browser-${userId}`,
      sendPush: (userId, payload) => delivered.push({ userId, payload }) });
  }
  restart();
  t.after(() => { app.stop(); alerts.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  function request(method, route, session, input = {}) {
    const body = { id, ...input };
    const endpoint = `/api/challenges/${route}`;
    const key = `${method} ${endpoint}`;
    const handle = app.routes[key] ?? alerts.routes[key];
    assert.ok(handle, key);
    return handle({ session, url: `${endpoint}?${new URLSearchParams(body)}`, body, headers: {} }, {});
  }
  return { checkinId, delivered, notices, request, restart, tick: () => alerts.tick(),
    one: session => request('GET', 'checkin', session, { checkinId }),
    quick: (session = 'phone', overrides) => request('POST', 'reaction', session, { checkinId, reaction: 'cheer', onlyIfAbsent: true, ...overrides }),
    react: (session, reaction) => request('POST', 'reaction', session, { checkinId, reaction }) };
}

test('concurrent shortcuts, a lost response and a restart use the same reaction and one author notice', async t => {
  const f = fixture(t);
  const preference = await f.request('PATCH', 'alerts/preference', 'owner', { delivery: 'immediate', pushKinds: ['reaction'] });
  assert.equal(preference.status, 200);
  const [phone, browser] = await Promise.all([f.quick('phone'), f.quick('browser')]);
  assert.equal(phone.status, 200);
  assert.deepEqual(browser, phone);
  const { social } = phone.data;
  assert.equal(social.myReaction, 'cheer');
  assert.deepEqual(social.reactionCounts, { like: 0, cheer: 1, together: 0 });
  assert.equal(f.notices.length, 1, 'the no-op never invokes the notifier');

  f.restart();
  assert.deepEqual(await f.quick(), phone);
  assert.equal(f.notices.length, 1);
  assert.deepEqual((await f.one('browser')).data.checkin.social, social);
  const detail = await f.request('GET', 'detail', 'browser');
  assert.deepEqual(detail.data.checkins.find(row => row.id === f.checkinId)?.social, social);
  const inbox = await f.request('GET', 'alerts', 'owner');
  assert.equal(inbox.data.items.filter(item => item.kind === 'reaction' && item.checkinId === f.checkinId).length, 1);
  await f.tick();
  f.restart();
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), ['owner']);
});

test('the shortcut preserves another device’s selection and the feed can still replace or clear it', async t => {
  const f = fixture(t);
  for (const reaction of ['like', 'together']) {
    const result = await f.react('browser', reaction);
    const notices = f.notices.length;
    assert.equal(result.status, 200);
    assert.deepEqual(await f.quick('phone'), result);
    assert.equal(f.notices.length, notices);
    assert.equal((await f.one('phone')).data.checkin.social.myReaction, reaction);
  }
  assert.equal((await f.react('browser', null)).data.social.myReaction, null);
  assert.equal((await f.quick('phone')).data.social.myReaction, 'cheer');
  assert.equal((await f.react('browser', 'like')).data.social.myReaction, 'like');
});

test('only the cheer shortcut accepts onlyIfAbsent, and only for someone else’s shared check-in', async t => {
  const f = fixture(t);
  for (const overrides of [{ reaction: 'like' }, { reaction: null }, { onlyIfAbsent: false }, { onlyIfAbsent: 'true' }]) {
    const rejected = await f.quick('phone', overrides);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.data.code, 'challenge-reaction-mode');
  }
  assert.equal((await f.quick('owner')).status, 404);
  assert.equal((await f.quick('outsider')).status, 404);
  assert.equal((await f.quick('signed-out')).status, 401);
  assert.equal(f.notices.length, 0);
  assert.equal((await f.react('owner', 'like')).status, 200, 'ordinary use retains the legacy contract');
});

for (const accessChange of ['stop sharing', 'withdraw', 'block from author', 'block from reader', 'leave']) {
  test(`a stale shortcut is denied after ${accessChange}`, async t => {
    const f = fixture(t);
    assert.equal((await f.one('phone')).status, 200);
    let changed;
    if (accessChange === 'stop sharing') {
      changed = await f.request('PATCH', 'audience', 'owner', { checkinId: f.checkinId, shareWithGroup: false });
    } else if (accessChange === 'withdraw') {
      changed = await f.request('POST', 'withdraw', 'owner', { checkinId: f.checkinId });
    } else if (accessChange === 'block from author') {
      changed = await f.request('POST', 'relationship', 'owner', { userId: 'member', operation: 'block' });
    } else if (accessChange === 'block from reader') {
      changed = await f.request('POST', 'relationship', 'phone', { userId: 'owner', operation: 'block' });
    } else {
      changed = await f.request('POST', 'leave', 'phone');
    }
    assert.equal(changed.status, 200);
    assert.equal((await f.quick('browser')).status, 404);
    assert.deepEqual(f.notices, []);
  });
}
