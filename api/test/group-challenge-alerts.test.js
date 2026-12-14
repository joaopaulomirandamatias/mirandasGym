import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';
import { createNoticeReturns } from '../challenges/notice-returns.js';

const group = 'group-fixture';
const item = 'approved-checkin';
const testDay = '2026-12-05';
const members = new Set(['ana', 'bia', 'caio']);
const allPushKinds = ['checkin-approved', 'achievement', 'reaction', 'comment'];
const milestoneKind = 'collective-milestone';
const at = hhmm => Date.parse(`${testDay}T${hhmm}:00Z`);

function restoreLegacyAchievementId(fixture, authorId, achievement) {
  const file = path.join(fixture.dataDir, 'challenges', 'activity-alerts.json');
  const diary = JSON.parse(fs.readFileSync(file, 'utf8'));
  const notice = diary.events.find(event =>
    event.kind === 'achievement' && event.challengeId === group && event.actorId === authorId && event.achievement === achievement);
  assert.ok(notice);
  notice.id = createHash('sha256').update(JSON.stringify(['achievement', group, authorId, achievement])).digest('base64url');
  fs.writeFileSync(file, JSON.stringify(diary));
  fixture.restart();
  return notice.id;
}

async function fixture(t, { groups = [group], extraUsers = [], timeZone = 'UTC', trackNotices = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-alerts-'));
  const noticeFile = path.join(dataDir, 'challenges', 'notice-returns.json');
  const users = new Set([...members, ...extraUsers]);
  const blocked = new Set();
  const blockedEpochs = new Map();
  const relationship = (viewerId, authorId) => [viewerId, authorId].sort().join(':');
  const shareAccess = (viewerId, authorId) =>
    users.has(viewerId) && users.has(authorId) && !blocked.has(relationship(viewerId, authorId));
  const following = new Set(['bia:ana']);
  const withdrawn = new Set();
  const earned = new Map([['ana', ['days7']]]);
  const milestones = new Map();
  const belowGoal = new Set();
  const weeklyRows = new Map();
  const checkinReactions = new Map();
  const checkinAuthors = new Map();
  const reactionLookups = [];
  const profile = new Map();
  const preferred = new Map([['bia', 'browser-bia'], ['ana', 'browser-ana']]);
  const sends = [];
  const noticeErrors = [];
  let app;
  let notices;
  let now = at('16:00');
  let epoch = 0;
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
        ? { id: challengeId, title: 'Grupo QA', timeZone, epoch, achievements: earned.get(viewerId) ?? [] } : null;
    },
    noticeReturnContext({ challengeId, viewerId, actorIds, epoch: sourceEpoch }) {
      return groups.includes(challengeId) && users.has(viewerId) && sourceEpoch <= epoch && actorIds.every(id =>
        shareAccess(viewerId, id) && sourceEpoch >= (blockedEpochs.get(relationship(viewerId, id)) ?? 0))
        ? { joinedAt: at('00:00'), epoch: sourceEpoch } : null;
    },
    noticeCheckinAuthor({ viewerId, checkinId }) {
      const author = checkinAuthors.get(checkinId);
      return author && shareAccess(viewerId, author) ? author : null;
    },
    weeklyContext({ challengeId, viewerId, weekStart, includeCandidates = true }) {
      if (!groups.includes(challengeId) || !users.has(viewerId)) return null;
      const rows = weeklyRows.get(challengeId) ?? [];
      const candidates = includeCandidates ? rows.filter(row => row.weekStart === weekStart &&
        (row.kind === milestoneKind
          ? !belowGoal.has(challengeId) && row.recipients.includes(viewerId)
          : row.actorId !== viewerId && shareAccess(viewerId, row.actorId) && !withdrawn.has(row.checkinId)))
        .map(({ kind, actorId, followed, epoch }) => ({ kind, actorId, epoch,
          followedAtPublication: followed?.includes(viewerId) })) : [];
      return { epoch: rows.length, timeZone, weekStart, candidates };
    },
    canSee({ challengeId, viewerId, authorId, checkinId, commentId, reactionUserId, followingOnly }) {
      return groups.includes(challengeId) && shareAccess(viewerId, authorId) &&
        ![checkinId, commentId, reactionUserId].filter(Boolean).some(id => withdrawn.has(id)) &&
        (!followingOnly || following.has(`${viewerId}:${authorId}`));
    },
    newsAudience({ challengeId, authorId, checkinId }) {
      if (!groups.includes(challengeId) || !users.has(authorId) || withdrawn.has(checkinId)) return null;
      return { epoch, members: [...users].filter(uid => uid !== authorId && shareAccess(uid, authorId))
        .map(id => ({ id, following: following.has(`${id}:${authorId}`) })) };
    },
    newsPeople({ challengeId, viewerId }) {
      return groups.includes(challengeId) ? [...users].filter(uid => uid !== viewerId && shareAccess(uid, viewerId))
        .map(id => ({ id, name: id.toUpperCase() })) : [];
    },
    checkinReactions({ challengeId, viewerId, checkinIds }) {
      reactionLookups.push({ challengeId, viewerId, checkinIds });
      return new Map(checkinIds.filter(id => checkinReactions.has(id)).map(id => [id, checkinReactions.get(id)]));
    },
  };
  function restart() {
    app?.stop();
    notices = trackNotices ? createNoticeReturns({ dataDir, now: () => now }) : undefined;
    app = createChallengeAlerts({
      dataDir, social: acl, now: () => now, enabled: () => enabled,
      noticeReturns: notices, onNoticeError: () => noticeErrors.push('unavailable'),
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
  async function call(suffix = '', { uid = 'bia', body, method, params, headers, resource = 'alerts' } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/challenges/${resource}${suffix}` +
      (body ? '' : '?' + new URLSearchParams({ id: group, ...params })), {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...(uid ? { Authorization: uid } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify({ id: group, ...body }) } : {})
    });
    return { status: res.status, data: await res.json() };
  }
  return {
    acl, call, dataDir, following, profile, preferred, restart, sends, withdrawn, earned, belowGoal, blocked, checkinReactions, reactionLookups,
    checkinAuthors, noticeErrors, noticeFile,
    noticeState: () => fs.existsSync(noticeFile) ? JSON.parse(fs.readFileSync(noticeFile, 'utf8'))
      : { episodes: [], sources: [], tickets: [] },
    blockNoticePair(viewer, author) {
      const pair = relationship(viewer, author);
      blocked.add(pair);
      blockedEpochs.set(pair, ++epoch);
      notices?.purge({ challengeId: group, userId: viewer, otherUserId: author });
    },
    unblockNoticePair: (viewer, author) => blocked.delete(relationship(viewer, author)),
    wall: options => call('', { ...options, resource: 'achievements' }),
    advance(hhmm, day = testDay) { now = Date.parse(`${day}T${hhmm}:00Z`); },
    reach(challengeId = group, recipients = [...members]) {
      milestones.set(challengeId, { challengeId, createdAt: now, recipients });
    },
    toggle(mode) { enabled = mode; },
    failPush() { failPush = true; },
    tick: () => app.tick(),
    remove: uid => app.removeUser(uid),
    leave(uid, challengeId = group) {
      users.delete(uid);
      app.record({ kind: 'membership-removed', challengeId, actorId: uid });
    },
    publishWeekly(data = {}) {
      const row = { kind: 'checkin-approved', challengeId: group, weekStart: '2026-11-30', actorId: 'ana',
        recipients: [...members], ...data };
      const rows = weeklyRows.get(row.challengeId) ?? [];
      const followed = [...users].filter(uid => following.has(`${uid}:${row.actorId}`));
      weeklyRows.set(row.challengeId, [...rows, { ...row, followed, epoch: rows.length + 1 }]);
      epoch = Math.max(epoch, rows.length + 1);
    },
    record(id, data = {}) {
      app.record({ id, kind: 'checkin-approved', challengeId: group, actorId: 'ana',
        ownerId: 'ana', checkinId: item, createdAt: now, ...data });
    },
  };
}

test('the inbox reads current reactions for visible approved check-ins on its page only', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 26; index++) {
    const checkinId = `checkin-${index}`;
    f.record(checkinId, { checkinId });
    f.checkinReactions.set(checkinId, index === 25 ? 'cheer' : null);
  }
  f.checkinReactions.delete('checkin-24');
  f.record('reply-to-bia', { kind: 'comment', checkinId: 'checkin-25', commentId: 'comment', ownerId: 'bia' });

  const { data } = await f.call();
  assert.equal(data.items.length, 25);
  assert.equal(data.nextOffset, 25);
  assert.equal(f.reactionLookups[0].checkinIds.length, 24);
  assert.deepEqual(f.reactionLookups[0].checkinIds.slice(0, 3), ['checkin-25', 'checkin-24', 'checkin-23']);
  assert.equal(f.reactionLookups[0].viewerId, 'bia');
  assert.ok(!Object.hasOwn(data.items[0], 'myReaction'));
  assert.equal(data.items[1].myReaction, 'cheer');
  assert.ok(!Object.hasOwn(data.items[2], 'myReaction'));
  assert.equal(data.items[3].myReaction, null);

  await f.call('', { params: { offset: data.nextOffset } });
  assert.deepEqual(f.reactionLookups[1].checkinIds, ['checkin-1', 'checkin-0']);
  delete f.acl.checkinReactions;
  const fallback = await f.call();
  assert.ok(fallback.data.items.every(entry => !Object.hasOwn(entry, 'myReaction')));
});

test('a legacy achievement remains in the inbox until its author opts into the wall', async t => {
  const f = await fixture(t, { groups: [group, 'other-group'] });
  assert.equal((await f.wall({ uid: '' })).status, 401);
  assert.equal((await f.wall({ body: { achievement: 'days7' } })).status, 409);
  assert.equal((await f.wall({ uid: 'ana', body: { achievement: 'forged' } })).status, 400);
  assert.equal((await f.wall({ uid: 'ana', body: { achievement: 'days7' }, headers: { 'x-revoke': '1' } })).status, 401);
  await f.call('/share', { uid: 'ana', body: { achievement: 'days7' } });
  const legacyId = restoreLegacyAchievementId(f, 'ana', 'days7');
  const readInbox = async () => (await f.call()).data.items;
  const [legacy] = await readInbox();
  assert.equal(legacy.kind, 'achievement');
  assert.equal(legacy.id, legacyId);
  assert.ok(!Object.hasOwn(legacy, 'achievementPublicationId'));
  assert.deepEqual((await f.wall()).data.items, []);
  assert.deepEqual((await f.wall({ uid: 'ana' })).data.ownAchievements, [
    { key: 'days7', label: '7 dias de treino', earned: true, publicationId: null },
  ]);

  const publish = () => f.wall({ uid: 'ana', body: { achievement: 'days7' } });
  const [first, duplicate] = await Promise.all([publish(), publish()]);
  const publication = first.data.item;
  assert.equal(duplicate.data.item.id, publication.id);
  const { id } = publication;
  const card = { id, key: 'days7', label: '7 dias de treino', author: { name: 'ANA' }, mine: false };
  assert.deepEqual((await f.wall()).data, { items: [card], nextOffset: null, ownAchievements: [] });
  assert.deepEqual((await f.wall({ uid: 'caio', params: { publicationId: id } })).data, { item: card });
  assert.deepEqual((await readInbox()).map(row => [row.id, row.achievementPublicationId]), [[legacy.id, id]]);
  assert.deepEqual((await f.call('', { uid: 'caio' })).data.items, []);
  assert.equal((await f.wall({ params: { id: 'other-group', publicationId: id } })).status, 404);
  assert.equal((await f.wall({ method: 'DELETE', params: { publicationId: id } })).status, 404);

  f.blocked.add('ana:bia');
  assert.deepEqual((await f.wall()).data.items, []);
  assert.deepEqual(await readInbox(), []);
  assert.equal((await f.wall({ params: { publicationId: id } })).status, 404);
  f.leave('caio');
  assert.equal((await f.wall({ uid: 'caio', params: { publicationId: id } })).status, 404);
  f.leave('ana');
  assert.deepEqual((await f.wall()).data.items, []);
});

test('withdrawal removes the notice and pending push, and republishing never reuses either identity', async t => {
  const f = await fixture(t);
  await f.call('/preference', { method: 'PATCH', body: { delivery: 'daily' } });
  const publish = () => f.wall({ uid: 'ana', body: { achievement: 'days7' } });
  const firstId = (await publish()).data.item.id;
  const oldAlert = restoreLegacyAchievementId(f, 'ana', 'days7');
  assert.equal((await f.call()).data.items[0].id, oldAlert);
  assert.equal((await f.wall({ method: 'DELETE', uid: 'ana', params: { publicationId: firstId } })).status, 200);
  f.restart();
  f.advance('19:00');
  await f.tick();
  assert.deepEqual(f.sends, []);
  assert.deepEqual((await f.call()).data.items, []);
  assert.equal((await f.call('/read', { body: { alertId: oldAlert } })).status, 404);
  assert.equal((await f.wall({ params: { publicationId: firstId } })).status, 404);

  const nextId = (await publish()).data.item.id;
  assert.notEqual(nextId, firstId);
  assert.equal((await f.wall({ params: { publicationId: nextId } })).status, 200);
  assert.equal((await f.wall({ params: { publicationId: firstId } })).status, 404);
  assert.equal((await f.call('/read', { body: { alertId: oldAlert } })).status, 404);
  await f.tick();
  assert.deepEqual((await f.call()).data.items, []);
  assert.deepEqual(f.sends, []);
});

test('a publication survives without recipients and can be withdrawn when its badge is no longer earned', async t => {
  const f = await fixture(t);
  f.following.clear();
  const { data: { item: { id } } } = await f.wall({ uid: 'ana', body: { achievement: 'days7' } });
  f.advance('19:00', '2027-01-10');
  f.restart();
  assert.deepEqual((await f.call()).data.items, []);
  assert.equal((await f.wall({ params: { publicationId: id } })).status, 200);

  f.earned.set('ana', []);
  assert.equal((await f.wall({ params: { publicationId: id } })).status, 404);
  assert.deepEqual((await f.wall({ uid: 'ana' })).data.ownAchievements, [
    { key: 'days7', label: '7 dias de treino', earned: false, publicationId: id },
  ]);
  assert.equal((await f.wall({ method: 'DELETE', uid: 'ana', params: { publicationId: id } })).status, 200);
  f.earned.set('ana', ['days7']);
  assert.equal((await f.wall({ params: { publicationId: id } })).status, 404);
});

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

test('weekly push is an explicit browser preference and uses durable activity beyond inbox retention', async t => {
  const f = await fixture(t, { timeZone: 'America/Sao_Paulo' });
  const patch = (body, uid) => f.call('/preference', { uid, method: 'PATCH', body });
  assert.equal((await f.call()).data.weeklySummary, false);
  assert.equal((await patch({ weeklySummary: 'true' })).status, 400);
  assert.equal((await patch({ weeklySummary: true }, 'caio')).status, 409);
  assert.equal((await patch({ weeklySummary: true }, 'visitor')).status, 404);
  f.publishWeekly({ checkinId: 'published-before-opt-in' });
  const enrolled = await patch({ weeklySummary: true });
  assert.equal(enrolled.status, 200);
  assert.equal(enrolled.data.weeklySummary, true);
  assert.equal(enrolled.data.delivery, 'off');
  f.publishWeekly({ checkinId: 'approved-that-week' });
  f.record('approved-that-week', { checkinId: 'approved-that-week' });
  for (let i = 0; i < 150; i++) f.record(`new-inbox-event-${i}`, { checkinId: `new-inbox-row-${i}` });
  const load = () => JSON.parse(fs.readFileSync(path.join(f.dataDir, 'challenges/activity-alerts.json'), 'utf8'));
  assert.equal(load().events.length, 150);
  assert.equal(load().events.some(row => row.checkinId === 'approved-that-week'), false);
  f.restart();
  assert.equal((await f.call()).data.weeklySummary, true);

  f.profile.set('bia', { reminderPolicy: { pauseUntil: Date.parse('2026-12-07T21:30:00Z'),
    quiet: { on: true, from: '21:30', to: '22:00', timeZone: 'Europe/London' } } });
  for (const time of ['20:59', '21:05', '21:55']) {
    f.advance(time, '2026-12-07');
    await f.tick();
    assert.deepEqual(f.sends, []);
  }
  f.preferred.set('bia', 'updated-browser');
  f.advance('22:00', '2026-12-07');
  f.failPush();
  await f.tick();
  assert.deepEqual(f.sends, [{
    uid: 'bia', target: 'updated-browser', ttl: 300,
    payload: { title: 'BudBoost', body: 'Seu resumo semanal está em Atividade.',
      challengeId: group, tag: `budboost-challenge-${group}-week-2026-11-30`, challengeWeekStart: '2026-11-30' }
  }]);
  assert.equal(load().policies.find(row => row.userId === 'bia').weeklyPushWeek, '2026-11-30');
  f.restart();
  f.advance('17:00', '2026-12-08');
  await f.tick();
  assert.equal(f.sends.length, 1);
  f.publishWeekly({ checkinId: 'a-new-week', weekStart: '2026-12-07' });
  f.advance('22:00', '2026-12-14');
  await f.tick();
  assert.deepEqual(f.sends.map(row => row.payload.challengeWeekStart), ['2026-11-30', '2026-12-07']);
  f.preferred.delete('bia');
  assert.equal((await patch({ weeklySummary: false })).data.weeklySummary, false);
});

test('weekly push honors opt-in, audience, unmute and category cutoffs and current access', async t => {
  const f = await fixture(t, { extraUsers: ['dora'] });
  const patch = (body, uid) => f.call('/preference', { uid, method: 'PATCH', body });
  f.publishWeekly({ checkinId: 'before-opt-in' });
  await patch({ weeklySummary: true }, 'bia');
  await patch({ weeklySummary: true, pushKinds: ['achievement'], newsAudience: 'interactions' }, 'ana');
  f.publishWeekly({ checkinId: 'before-audience-change', actorId: 'caio' });
  await patch({ newsAudience: 'group' }, 'bia');
  f.publishWeekly({ checkinId: 'before-mute' });
  await patch({ mute: { userId: 'ana', muted: true } }, 'bia');
  f.publishWeekly({ checkinId: 'during-mute' });
  await patch({ mute: { userId: 'ana', muted: false } }, 'bia');
  await patch({ pushKinds: ['comment'] }, 'bia');
  f.publishWeekly({ checkinId: 'during-disabled-category' });
  await patch({ pushKinds: ['checkin-approved'] }, 'bia');
  f.publishWeekly({ checkinId: 'withdrawn-later' });
  f.withdrawn.add('withdrawn-later');
  f.publishWeekly({ checkinId: 'blocked-later', actorId: 'caio' });
  f.blocked.add('bia:caio');
  f.publishWeekly({ checkinId: 'author-deleted', actorId: 'dora' });
  f.leave('dora');
  f.publishWeekly({ kind: milestoneKind, recipients: ['ana', 'bia'] });
  f.belowGoal.add(group);
  f.advance('18:00', '2026-12-07');
  f.restart();
  await f.tick();
  assert.deepEqual(f.sends, []);
  f.belowGoal.delete(group);
  await f.tick();
  assert.deepEqual(f.sends.map(({ uid, payload }) => [uid, payload.challengeWeekStart]), [['ana', '2026-11-30']]);
});

test('a weekly and daily digest coalesce without reading the inbox or exposing activity details', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/preference', { method: 'PATCH', body: { delivery: 'daily', weeklySummary: true } })).status, 200);
  f.publishWeekly({ checkinId: 'this-week-shared' });
  f.advance('18:01', '2026-12-07');
  f.record('current-comment', { kind: 'comment', commentId: 'private-ref', ownerId: 'bia' });
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].payload.challengeWeekStart, '2026-11-30');
  assert.match(f.sends[0].payload.body, /resumo semanal.*caixa de avisos/);
  assert.doesNotMatch(JSON.stringify(f.sends[0].payload), /this-week-shared|private-ref|\bana\b|\bbia\b/i);
  assert.equal((await f.call()).data.unreadCount, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'challenges/activity-alerts.json'), 'utf8'));
  const policy = saved.policies.find(row => row.userId === 'bia');
  assert.equal(policy.weeklyPushWeek, '2026-11-30');
  assert.equal(policy.pushDay, '2026-12-07');
  assert.equal(policy.pushCursor, saved.seq);
  f.restart();
  await f.tick();
  assert.equal(f.sends.length, 1);
});

test('weekly notifications stop at the local window boundary and cannot be delivered after leaving', async t => {
  const f = await fixture(t);
  const enable = uid => f.call('/preference', { uid, method: 'PATCH', body: { weeklySummary: true, newsAudience: 'group' } });
  f.preferred.set('caio', 'caio-browser');
  await enable('bia');
  await enable('caio');
  f.publishWeekly({ checkinId: 'shared-before-leaving' });
  f.leave('bia');
  f.advance('23:58', '2026-12-08');
  await f.tick();
  assert.deepEqual(f.sends.map(({ uid, ttl }) => [uid, ttl]), [['caio', 119]]);
  f.advance('00:00', '2026-12-09');
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal((await f.call()).status, 404);
});

test('individual opens measure a grouped notice once without treating bulk reads as openings', async t => {
  const f = await fixture(t, { trackNotices: true, extraUsers: ['dani'] });
  const react = userId => f.record(`reaction-${userId}`, { kind: 'reaction', actorId: userId, ownerId: 'bia' });
  react('ana');
  react('caio');
  const first = (await f.call()).data.items[0];
  assert.equal((await f.call('/read', { body: { all: true } })).status, 200);
  assert.equal(f.noticeState().episodes.length, 0);
  assert.equal((await f.call('/read', { body: { alertId: first.id } })).status, 200);
  assert.deepEqual(f.noticeState().episodes.map(row => row.actorIds), [['ana', 'caio']]);

  react('dani');
  const newest = (await f.call()).data.items[0];
  assert.notEqual(newest.id, first.id);
  assert.equal((await f.call('/read', { body: { alertId: newest.id } })).status, 200);
  assert.equal(f.noticeState().sources.length, 1);
  assert.equal(f.noticeState().episodes.length, 1);
});

test('a new reaction can count even when paired with a visible legacy reaction', async t => {
  const f = await fixture(t, { trackNotices: true });
  f.record('legacy-reaction', { kind: 'reaction', ownerId: 'bia' });
  const activity = path.join(f.dataDir, 'challenges', 'activity-alerts.json');
  const saved = JSON.parse(fs.readFileSync(activity, 'utf8'));
  delete saved.events[0].noticeEpoch;
  fs.writeFileSync(activity, JSON.stringify(saved));
  f.restart();

  const read = async () => {
    const { id } = (await f.call()).data.items[0];
    assert.equal((await f.call('/read', { body: { alertId: id } })).status, 200);
  };
  await read();
  assert.equal(f.noticeState().episodes.length, 0);
  f.record('new-reaction', { kind: 'reaction', ownerId: 'bia', actorId: 'caio' });
  await read();
  assert.deepEqual(f.noticeState().episodes.map(row => row.actorIds), [['caio']]);
});

test('a push attempt creates only a receipt and a confirmed tap is bound to the challenge and account', async t => {
  const otherGroup = 'other-challenge';
  const f = await fixture(t, { trackNotices: true, groups: [group, otherGroup] });
  await f.call('/preference', { method: 'PATCH', body: { delivery: 'immediate' } });
  f.record('source');
  await f.tick();
  const { challengeOpenReceipt: receipt, ...payload } = f.sends[0].payload;
  assert.match(receipt, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(payload).sort(), ['body', 'challengeId', 'tag', 'title']);
  assert.equal(f.noticeState().tickets.length, 1);
  assert.equal(f.noticeState().episodes.length, 0);
  assert.ok(!JSON.stringify(f.noticeState()).includes(receipt));
  f.restart();

  const reply = { status: 200, data: { ok: true } };
  assert.equal((await f.call('/open', { body: { receipt }, uid: null })).status, 401);
  assert.equal((await f.call('/open', { body: { receipt }, headers: { 'x-revoke': '1' } })).status, 401);
  assert.deepEqual(await f.call('/open', { uid: 'caio', body: { receipt } }), reply);
  assert.deepEqual(await f.call('/open', { body: { id: otherGroup, receipt } }), reply);
  assert.deepEqual(await f.call('/open', { body: { receipt: 'x'.repeat(43) } }), reply);
  assert.equal(f.noticeState().tickets.length, 1);
  assert.equal(f.noticeState().episodes.length, 0);

  assert.deepEqual(await f.call('/open', { body: { receipt } }), reply);
  assert.deepEqual(await f.call('/open', { body: { receipt } }), reply);
  assert.equal(f.noticeState().tickets.length, 0);
  assert.equal(f.noticeState().episodes.length, 1);
  const { id } = (await f.call()).data.items[0];
  assert.equal((await f.call('/read', { body: { alertId: id } })).status, 200);
  assert.equal(f.noticeState().sources.length, 1);
});

test('regular and coalesced digests skip unverifiable older sources when issuing a receipt', async t => {
  for (const withWeekly of [false, true]) {
    await t.test(withWeekly ? 'weekly fallback' : 'next regular notice', async t => {
      const f = await fixture(t, { trackNotices: true });
      await f.call('/preference', { method: 'PATCH', body: { delivery: 'immediate', weeklySummary: withWeekly } });
      f.advance('18:00', '2026-12-07');
      f.record('pre-block-comment', { kind: 'comment', actorId: 'caio', ownerId: 'bia', commentId: 'old' });
      f.blockNoticePair('bia', 'caio');
      f.unblockNoticePair('bia', 'caio');
      if (withWeekly) f.publishWeekly({ checkinId: 'weekly-only-valid-source' });
      else f.record('verified-comment', { kind: 'comment', ownerId: 'bia', commentId: 'new' });

      await f.tick();
      assert.equal(f.sends.length, 1);
      const { payload } = f.sends[0];
      assert.equal(Object.hasOwn(payload, 'challengeWeekStart'), withWeekly);
      const receipt = payload.challengeOpenReceipt;
      assert.match(receipt, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(f.noticeState().tickets[0].proof.kind, withWeekly ? 'weekly' : 'inbox');
      assert.equal((await f.call('/open', { body: { receipt } })).status, 200);
      assert.deepEqual(f.noticeState().episodes.map(row => row.actorIds), [['ana']]);
    });
  }
});

test('a blocked check-in author invalidates a direct notice after unblocking', async t => {
  const f = await fixture(t, { trackNotices: true });
  await f.call('/preference', { method: 'PATCH', body: { delivery: 'immediate' } });
  f.checkinAuthors.set(item, 'caio');
  f.record('direct-notice', { kind: 'comment', ownerId: 'bia', commentId: 'comment-one' });
  await f.tick();
  const receipt = f.sends[0].payload.challengeOpenReceipt;
  assert.match(receipt, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(f.noticeState().tickets[0].actorIds, ['ana', 'caio']);
  const { id } = (await f.call()).data.items[0];
  await f.call('/read', { body: { alertId: id } });
  assert.equal(f.noticeState().episodes.length, 1);

  f.blockNoticePair('bia', 'caio');
  f.unblockNoticePair('bia', 'caio');
  assert.deepEqual(await f.call('/open', { body: { receipt } }), { status: 200, data: { ok: true } });
  assert.equal((await f.call('/read', { body: { alertId: id } })).status, 200);
  assert.deepEqual(f.noticeState(), { version: 1, tickets: [], sources: [], episodes: [] });
  f.record('new-direct-notice', { kind: 'comment', ownerId: 'bia', commentId: 'comment-two' });
  const { id: freshId } = (await f.call()).data.items[0];
  assert.equal((await f.call('/read', { body: { alertId: freshId } })).status, 200);
  assert.equal(f.noticeState().episodes.length, 1);
});

test('weekly receipts recheck the original candidate without resending or accepting a replacement', async t => {
  const f = await fixture(t, { trackNotices: true });
  await f.call('/preference', { method: 'PATCH', body: { weeklySummary: true } });
  f.publishWeekly({ checkinId: 'weekly-first' });
  f.advance('18:00', '2026-12-07');
  await f.tick();
  const first = f.sends[0].payload.challengeOpenReceipt;
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.noticeState().episodes.length, 0);
  assert.equal((await f.call('/open', { body: { receipt: first } })).status, 200);
  assert.equal(f.noticeState().episodes.length, 1, 'the already-sent week still accepts a valid tap');

  f.publishWeekly({ checkinId: 'weekly-next', weekStart: '2026-12-07' });
  f.advance('18:00', '2026-12-14');
  await f.tick();
  const second = f.sends[1].payload.challengeOpenReceipt;
  assert.match(second, /^[A-Za-z0-9_-]{43}$/);
  f.withdrawn.add('weekly-next');
  f.publishWeekly({ checkinId: 'weekly-replacement', weekStart: '2026-12-07' });
  assert.equal((await f.call('/open', { body: { receipt: second } })).status, 200);
  assert.equal(f.noticeState().tickets.length, 0);
  assert.equal(f.noticeState().episodes.length, 1);
});

test('the notice metrics store may fail without blocking push or an inbox read', async t => {
  const f = await fixture(t, { trackNotices: true });
  await f.call('/preference', { method: 'PATCH', body: { delivery: 'immediate' } });
  fs.writeFileSync(f.noticeFile, '{');
  f.record('still-deliver');
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.ok(!Object.hasOwn(f.sends[0].payload, 'challengeOpenReceipt'));
  const { id } = (await f.call()).data.items[0];
  assert.equal((await f.call('/read', { body: { alertId: id } })).status, 200);
  assert.equal((await f.call()).data.unreadCount, 0);
  assert.ok(f.noticeErrors.length > 0);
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
