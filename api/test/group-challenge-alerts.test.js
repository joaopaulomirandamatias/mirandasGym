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
const allPushKinds = ['checkin-approved', 'achievement', 'reaction', 'comment'];
const milestoneKind = 'collective-milestone';
const at = hhmm => Date.parse(`${testDay}T${hhmm}:00Z`);

async function fixture(t, { groups = [group], extraUsers = [] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-alerts-'));
  const users = new Set([...members, ...extraUsers]);
  const blocked = new Set();
  const shareAccess = (viewerId, authorId) =>
    users.has(viewerId) && users.has(authorId) && !blocked.has([viewerId, authorId].sort().join(':'));
  const following = new Set(['bia:ana']);
  const withdrawn = new Set();
  const earned = new Map([['ana', ['days7']]]);
  const milestones = new Map();
  const belowGoal = new Set();
  const profile = new Map();
  const preferred = new Map([['bia', 'browser-bia'], ['ana', 'browser-ana']]);
  const sends = [];
  let app;
  let now = at('16:00');
  let enabled = true;
  let failPush = false;
  const acl = {
    collectiveMilestones(challengeId) {
      return [...milestones.values()].filter(item => !challengeId || item.challengeId === challengeId);
    },
    canSeeCollectiveMilestone({ challengeId, viewerId }) {
      return groups.includes(challengeId) && users.has(viewerId) && !belowGoal.has(challengeId) &&
        milestones.get(challengeId)?.recipients.includes(viewerId);
    },
    context({ challengeId, viewerId }) {
      return groups.includes(challengeId) && users.has(viewerId)
        ? { id: challengeId, title: 'Grupo QA', timeZone: 'UTC', achievements: earned.get(viewerId) ?? [] } : null;
    },
    canSee({ challengeId, viewerId, authorId, checkinId, commentId, reactionUserId, followingOnly }) {
      return groups.includes(challengeId) && shareAccess(viewerId, authorId) &&
        ![checkinId, commentId, reactionUserId].filter(Boolean).some(id => withdrawn.has(id)) &&
        (!followingOnly || following.has(`${viewerId}:${authorId}`));
    },
    newsAudience({ challengeId, authorId, checkinId }) {
      if (!groups.includes(challengeId) || !users.has(authorId) || withdrawn.has(checkinId)) return null;
      return { epoch: 0, members: [...users].filter(uid => uid !== authorId && shareAccess(uid, authorId))
        .map(id => ({ id, following: following.has(`${id}:${authorId}`) })) };
    },
    newsPeople({ challengeId, viewerId }) {
      return groups.includes(challengeId) ? [...users].filter(uid => uid !== viewerId && shareAccess(uid, viewerId))
        .map(id => ({ id, name: id.toUpperCase() })) : [];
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
    acl, call, dataDir, following, profile, preferred, restart, sends, withdrawn, earned, belowGoal, blocked,
    advance(hhmm, day = testDay) { now = Date.parse(`${day}T${hhmm}:00Z`); },
    reach(challengeId = group, recipients = [...members]) {
      milestones.set(challengeId, { challengeId, createdAt: now, recipients });
    },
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

test('new group news is admitted for each of the three preferences and never contains private check-ins', async t => {
  const f = await fixture(t, { extraUsers: ['dora'] });
  f.following.add('dora:ana');
  const patch = (uid, body) => f.call('/preference', { uid, method: 'PATCH', body });
  assert.equal((await f.call()).data.newsAudience, 'following');
  assert.equal((await patch('caio', { newsAudience: 'group' })).data.newsAudience, 'group');
  assert.equal((await patch('dora', { newsAudience: 'interactions' })).data.newsAudience, 'interactions');
  assert.equal((await patch('visitor', { newsAudience: 'group' })).status, 404);
  assert.equal((await patch('bia', { newsAudience: 'other' })).status, 400);
  assert.equal((await patch('bia', { mute: { userId: 'bia', muted: true } })).status, 400);
  assert.equal((await patch('bia', { mute: { userId: 'visitor', muted: true } })).status, 404);
  assert.equal((await patch('bia', { mute: { userId: 'ana', muted: true, extra: true } })).status, 400);

  f.record('valid-checkin');
  f.withdrawn.add('private-checkin');
  f.record('private', { checkinId: 'private-checkin' });
  assert.equal((await f.call('/share', { uid: 'ana', body: { achievement: 'days7' } })).status, 200);
  f.record('direct-comment', { kind: 'comment', ownerId: 'dora', commentId: 'comment-id' });
  const box = uid => f.call('', { uid }).then(({ data }) => data);
  for (const uid of ['bia', 'caio']) {
    const { items } = await box(uid);
    assert.deepEqual(items.map(row => row.kind), ['achievement', 'checkin-approved']);
    assert.equal(items[1].checkinId, item);
    assert.equal(items.some(row => 'recipients' in row || 'groupRecipients' in row || 'newsEpoch' in row), false);
  }
  assert.deepEqual((await box('dora')).items.map(row => row.kind), ['comment']);
  assert.deepEqual((await box('ana')).items, []);
  f.restart();
  assert.equal((await box('caio')).newsAudience, 'group');
  f.following.delete('bia:ana');
  assert.deepEqual((await box('bia')).items, []);
  assert.equal((await box('caio')).items.length, 2);
  f.blocked.add('ana:caio');
  assert.deepEqual((await box('caio')).items, []);
  assert.equal((await box('caio')).newsPeople.some(person => person.id === 'ana'), false);
});

test('switching the audience admits only new news in that mode and leaves direct push eligible', async t => {
  const f = await fixture(t);
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  const ids = async () => (await f.call()).data.items.map(row => row.checkinId);
  assert.equal((await patch({ delivery: 'immediate' })).status, 200);
  f.record('followed', { checkinId: 'old-followed' });
  f.record('not-followed', { actorId: 'caio', checkinId: 'old-nonfollower' });
  assert.deepEqual(await ids(), ['old-followed']);
  assert.equal((await patch({ newsAudience: 'group' })).data.delivery, 'immediate');
  await f.tick();
  assert.deepEqual(await ids(), ['old-followed']);
  assert.equal(f.sends.length, 0);

  f.record('new-nonfollower', { actorId: 'caio', checkinId: 'new-nonfollower' });
  assert.deepEqual(await ids(), ['new-nonfollower', 'old-followed']);
  await f.tick();
  assert.equal(f.sends.length, 1);
  f.advance('17:00');
  f.record('pending-before-new-mode', { checkinId: 'pending-news' });
  f.record('pending-direct', { kind: 'reaction', ownerId: 'bia', checkinId: 'my-checkin' });
  await patch({ newsAudience: 'interactions' });
  await f.tick();
  assert.equal(f.sends.length, 2, 'a direct notice still qualified');
  assert.deepEqual(await ids(), ['my-checkin', 'pending-news', 'new-nonfollower', 'old-followed']);
});

test('muting one peer is private and local to the challenge, and unmuting sends no old news', async t => {
  const other = 'other-group';
  const f = await fixture(t, { groups: [group, other] });
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  const setMute = muted => patch({ mute: { userId: 'ana', muted } });
  await patch({ delivery: 'immediate', newsAudience: 'group' });
  f.record('before-mute', { checkinId: 'before-mute' });
  const muted = await setMute(true);
  assert.deepEqual(muted.data.newsPeople.find(row => row.id === 'ana'), { id: 'ana', name: 'ANA', muted: true });
  assert.equal((await f.call('', { params: { id: other } })).data.newsPeople.find(row => row.id === 'ana').muted, false);
  assert.equal((await f.call('', { uid: 'ana' })).data.newsPeople.find(row => row.id === 'bia').muted, false);
  f.record('while-muted', { checkinId: 'while-muted' });
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.restart();
  assert.equal((await f.call()).data.newsPeople.find(row => row.id === 'ana').muted, true);
  assert.deepEqual((await f.call()).data.items.map(row => row.checkinId), ['before-mute']);
  assert.equal((await setMute(false)).status, 200);
  await f.tick();
  assert.equal(f.sends.length, 0);

  await setMute(true);
  f.record('other-person', { actorId: 'caio', checkinId: 'other-pending' });
  f.record('direct-from-muted', { kind: 'comment', ownerId: 'bia', checkinId: 'own-checkin', commentId: 'comment-id' });
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].uid, 'bia');
  assert.deepEqual((await f.call()).data.items.map(row => row.checkinId), ['own-checkin', 'other-pending', 'before-mute']);
  f.record('ana-left', { kind: 'membership-removed', actorId: 'ana' });
  assert.equal((await f.call()).data.newsPeople.find(row => row.id === 'ana').muted, false);
});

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

test('collective milestones disclose only a notice and retain its read state through reversals', async t => {
  const f = await fixture(t);
  f.following.clear();
  f.record('unverified-milestone', { kind: milestoneKind });
  assert.deepEqual((await f.call()).data.items, []);
  f.reach(group, ['ana', 'bia']);
  f.record('crossing', { kind: milestoneKind });
  f.record('retried-crossing', { kind: milestoneKind });
  assert.equal((await f.call('', { uid: 'visitor' })).status, 404);
  assert.deepEqual((await f.call('', { uid: 'caio' })).data.items, []);
  assert.equal((await f.call('/share', { body: { achievement: milestoneKind } })).status, 400);
  const box = (await f.call()).data;
  assert.equal(box.items.length, 1);
  assert.equal(box.unreadCount, 1);
  const { id } = box.items[0];
  assert.deepEqual(box.items[0], { id, kind: milestoneKind, read: false, text: 'O grupo atingiu a meta coletiva de dias de treino.' });
  const mark = () => f.call('/read', { body: { alertId: id } });
  assert.equal((await mark()).status, 200);
  f.belowGoal.add(group);
  assert.deepEqual((await f.call()).data.items, []);
  assert.equal((await mark()).status, 404);
  f.restart();
  f.belowGoal.delete(group);
  f.record('new-crossing-after-reversal', { kind: milestoneKind });
  assert.deepEqual((await f.call()).data.items, [{ ...box.items[0], read: true }]);
  f.record('bia-left', { kind: 'membership-removed', actorId: 'bia' });
  assert.deepEqual((await f.call()).data.items, []);
  assert.equal((await f.call('', { uid: 'ana' })).data.unreadCount, 1);
});

test('collective push uses the achievement choice for immediate and daily alerts, and validates the current score', async t => {
  const f = await fixture(t);
  const patch = (uid, body) => f.call('/preference', { uid, method: 'PATCH', body });
  assert.equal((await patch('bia', { delivery: 'immediate', pushKinds: ['achievement'] })).status, 200);
  assert.equal((await patch('ana', { delivery: 'daily', pushKinds: ['achievement'] })).status, 200);
  f.reach();
  f.record('crossing', { kind: milestoneKind });
  f.belowGoal.add(group);
  await f.tick();
  assert.deepEqual(f.sends, []);
  f.belowGoal.delete(group);
  await f.tick();
  assert.deepEqual(f.sends.map(({ uid }) => uid), ['bia']);
  assert.deepEqual(f.sends[0].payload, { title: 'BudBoost', body: 'Você tem novidade em um desafio.',
    tag: `budboost-challenge-${group}`, challengeId: group });
  f.advance('18:30');
  await f.tick();
  assert.deepEqual(f.sends.map(({ uid }) => uid), ['bia', 'ana']);
  assert.equal(f.sends[1].payload.body, 'Seu resumo dos desafios está na caixa de avisos.');
  f.restart();
  f.advance('21:00');
  f.record('retry', { kind: milestoneKind });
  await f.tick();
  assert.equal(f.sends.length, 2);
});

test('collective milestones recovered while achievement push is muted do not push on reactivation', async t => {
  const f = await fixture(t);
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  await patch({ delivery: 'immediate', pushKinds: [] });
  f.reach();
  // Leave the marker in the challenge until the preference changes, as if the
  // callback had been interrupted. Before opting back in it must be reconciled.
  const enabled = await patch({ pushKinds: ['achievement'] });
  assert.equal(enabled.data.items[0].kind, milestoneKind);
  await f.tick();
  assert.deepEqual(f.sends, []);
  assert.equal((await f.call()).data.unreadCount, 1);
});

test('collective delivery recovers failed journaling and keeps its receipt through event retention', async t => {
  const f = await fixture(t);
  const alertsFile = path.join(f.dataDir, 'challenges/activity-alerts.json');
  const temporaryFile = alertsFile + '.tmp';
  fs.mkdirSync(temporaryFile, { recursive: true });
  f.reach();
  assert.throws(() => f.record('crossing', { kind: milestoneKind }), { code: 'EISDIR' });
  assert.equal(fs.existsSync(alertsFile), false);
  fs.rmdirSync(temporaryFile);
  f.restart();
  // Mark all immediately after restart, even if no GET has opened the inbox yet.
  assert.equal((await f.call('/read', { body: { all: true } })).status, 200);
  assert.equal((await f.call()).data.items[0].read, true);
  const load = () => JSON.parse(fs.readFileSync(alertsFile, 'utf8'));
  assert.deepEqual(load().recordedMilestones, [group]);
  for (let i = 0; i < 150; i++) f.record(`later-checkin-${i}`);
  assert.equal(load().events.some(event => event.kind === milestoneKind), false);
  const covered = load().seq;
  f.restart();
  f.record('replayed-milestone', { kind: milestoneKind });
  assert.equal((await f.call()).data.items.some(event => event.kind === milestoneKind), false);
  assert.equal(load().seq, covered);
  assert.deepEqual(load().recordedMilestones, [group]);
});

test('missing or expired collective audiences are recorded without retrospective notices', async t => {
  const second = 'another-milestone-group';
  const f = await fixture(t, { groups: [group, second] });
  f.reach(group, []);
  f.record('empty', { kind: milestoneKind });
  f.reach(second);
  f.advance('16:00', '2027-01-05');
  f.restart();
  assert.deepEqual((await f.call('', { params: { id: second } })).data.items, []);
  const load = () => JSON.parse(fs.readFileSync(path.join(f.dataDir, 'challenges/activity-alerts.json'), 'utf8'));
  assert.deepEqual(load().recordedMilestones, [group, second]);
  assert.deepEqual(load().events, []);
  f.record('group-removed', { kind: 'challenge-removed' });
  assert.deepEqual(load().recordedMilestones, [second]);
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

test('push categories restore legacy defaults, validate a strict subset and persist canonical choices', async t => {
  const f = await fixture(t);
  const patch = (body, uid) => f.call('/preference', { uid, method: 'PATCH', body });
  assert.deepEqual((await f.call()).data.pushKinds, allPushKinds);
  assert.equal((await patch({ delivery: 'immediate' })).status, 200);
  const file = path.join(f.dataDir, 'challenges', 'activity-alerts.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved.policies[0], 'pushKinds'), false);
  f.restart();
  assert.deepEqual((await f.call()).data.pushKinds, allPushKinds);

  for (const wrong of [null, 'reaction', {}, ['news'], [null], ['comment', 'comment'], [...allPushKinds, 'unknown']]) {
    assert.equal((await patch({ pushKinds: wrong })).status, 400);
  }
  assert.equal((await patch({})).status, 400);
  assert.equal((await patch({ pushKinds: [], title: 'unexpected' })).status, 400);
  assert.equal((await patch({ pushKinds: [], delivery: 'hourly' })).status, 400);
  assert.equal((await patch({ pushKinds: [] }, null)).status, 401);
  assert.equal((await patch({ pushKinds: [] }, 'visitor')).status, 404);
  assert.deepEqual((await f.call()).data.pushKinds, allPushKinds);

  f.preferred.delete('bia');
  const changed = await patch({ pushKinds: ['comment', 'checkin-approved'] });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.browserReady, false);
  assert.equal(changed.data.delivery, 'immediate');
  assert.deepEqual(changed.data.pushKinds, ['checkin-approved', 'comment']);
  assert.deepEqual((await f.call('', { uid: 'ana' })).data.pushKinds, allPushKinds);
  f.restart();
  assert.deepEqual((await f.call()).data.pushKinds, ['checkin-approved', 'comment']);
  const everythingMuted = await patch({ delivery: 'off', pushKinds: [] });
  assert.equal(everythingMuted.status, 200);
  assert.deepEqual(everythingMuted.data.pushKinds, []);
  f.restart();
  assert.deepEqual((await f.call()).data.pushKinds, []);
  f.preferred.set('bia', 'browser-bia');
  assert.deepEqual((await patch({ delivery: 'daily' })).data.pushKinds, []);
});

test('immediate push preserves other pending categories and skips old events after re-enabling a category', async t => {
  const f = await fixture(t);
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  assert.equal((await patch({ delivery: 'immediate' })).status, 200);
  f.record('approval-previously-eligible');
  f.record('kept-comment', { kind: 'comment', actorId: 'ana', ownerId: 'bia', commentId: 'c1' });
  assert.equal((await patch({ pushKinds: ['comment'] })).status, 200);
  f.restart();
  await f.tick();
  assert.equal(f.sends.length, 1, 'changing categories preserves the pending comment');
  assert.deepEqual((await f.call()).data.items.map(row => row.kind), ['comment', 'checkin-approved']);

  f.advance('16:16');
  f.record('approval-while-disabled');
  await f.tick();
  assert.equal(f.sends.length, 1, 'a visible approval alone is muted');
  assert.equal((await patch({ pushKinds: ['comment', 'checkin-approved'] })).status, 200);
  f.restart();
  await f.tick();
  assert.equal(f.sends.length, 1, 'reactivation does not revive events recorded while muted');
  f.record('new-approval');
  await f.tick();
  assert.equal(f.sends.length, 2);
  assert.equal((await f.call()).data.unreadCount, 4);
  await f.tick();
  assert.equal(f.sends.length, 2, 'the new event is consumed by the first push');
});

test('disabling all categories discards pending push but keeps inbox and sharing available', async t => {
  const f = await fixture(t);
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  await patch({ delivery: 'immediate' });
  f.record('before-disabling');
  await patch({ pushKinds: [] });
  f.record('after-disabling');
  await f.tick();
  assert.equal(f.sends.length, 0);
  const shared = await f.call('/share', { uid: 'ana', body: { achievement: 'days7' } });
  assert.equal(shared.data.achievements[0].shared, true);
  assert.equal((await f.call()).data.unreadCount, 3);
  await patch({ pushKinds: allPushKinds });
  f.restart();
  await f.tick();
  assert.equal(f.sends.length, 0, 'pending events on both sides of disabling stay muted');
  f.withdrawn.add(item);
  f.record('new-but-no-longer-visible');
  await f.tick();
  assert.equal(f.sends.length, 0, 'enabling a category never bypasses visibility');
  assert.deepEqual((await f.call()).data.items.map(row => row.kind), ['achievement']);
});

test('daily digests use selected categories per challenge and keep the lock-screen message generic', async t => {
  const other = 'another-group';
  const f = await fixture(t, { groups: [group, other] });
  const patch = body => f.call('/preference', { method: 'PATCH', body });
  await patch({ delivery: 'daily', pushKinds: ['achievement'] });
  await patch({ id: other, delivery: 'daily' });
  f.record('suppressed-approval');
  f.record('allowed-in-the-other-group', { challengeId: other });
  f.advance('18:10');
  await f.tick();
  assert.deepEqual(f.sends.map(entry => entry.payload.challengeId), [other]);
  assert.deepEqual((await f.call('', { params: { id: other } })).data.pushKinds, allPushKinds);
  assert.deepEqual((await f.call()).data.items.map(row => row.kind), ['checkin-approved']);

  await f.call('/share', { uid: 'ana', body: { achievement: 'days7' } });
  f.advance('18:26');
  await f.tick();
  assert.deepEqual(f.sends.map(entry => entry.payload.challengeId), [other, group]);
  assert.deepEqual(f.sends.at(-1).payload, {
    title: 'BudBoost', body: 'Seu resumo dos desafios está na caixa de avisos.',
    tag: `budboost-challenge-${group}`, challengeId: group,
  });
  assert.deepEqual((await f.call()).data.items.map(row => row.kind), ['achievement', 'checkin-approved']);
});
