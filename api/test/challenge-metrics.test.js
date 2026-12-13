import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memberView } from '../challenges/social.js';
import { summarizeChallengeMetrics } from '../challenges/metrics.js';

const NOW = Date.parse('2026-12-13T02:00:00Z');
const existing = new Set(['host', 'ana', 'bia', 'caio', 'davi', 'disabled']);
const alive = id => existing.has(id);
const viewerOf = (group, id) => memberView(group, id, userId => alive(userId) && userId !== 'disabled');
const isEnded = (group, at) => new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeZone: group.timeZone }).format(at) > group.endDate;
const snapshot = (groups, newsMutes = []) => summarizeChallengeMetrics(groups, { generatedAt: NOW, alive, viewerOf, isEnded, newsMutes });
const group = (id, organizerId, people, extra = {}) => ({
  id, organizerId, members: people.map(userId => ({ userId })), checkins: [], endDate: '2026-12-11', timeZone: 'America/Sao_Paulo',
  ...extra,
});
const photo = (userId, extra = {}) => ({ userId, day: '2026-12-10', status: 'approved', shareWithGroup: false, ...extra });
const noCounts = { replies: null, encouragements: null, peopleWithMutes: null };

test('counts current invitation memberships, private approvals and current goals in ended groups', () => {
  const first = group('one', 'ana', ['ana', 'bia', 'caio', 'disabled', 'deleted'], {
    collectiveGoalDays: 3,
    checkins: [photo('ana'), photo('ana'), photo('ana', { day: '2026-12-11' }), photo('bia'), photo('deleted')],
  });
  const second = group('two', 'bia', ['bia', 'ana', 'caio'], {
    collectiveGoalDays: 2, checkins: [photo('caio', { shareWithGroup: true, audienceLocked: true })],
  });
  const third = group('three', 'caio', ['caio', 'ana', 'bia'], { collectiveGoalDays: 1 });
  const open = group('open', 'ana', ['ana', 'bia', 'caio'], {
    collectiveGoalDays: 1, endDate: '2026-12-12', checkins: [photo('caio')],
  });
  const withoutGoal = group('casual', 'ana', ['ana']);
  const gone = group('gone', 'deleted', ['deleted', 'ana', 'bia'], { collectiveGoalDays: 1, checkins: [photo('ana')] });
  const groups = [first, second, third, open, withoutGoal, gone];
  assert.deepEqual(snapshot(groups), {
    generatedAt: NOW,
    participation: { memberships: 14, joinedByInvite: 9, withApprovedCheckin: 4 },
    completion: { eligible: 3, reached: 1 },
    rejectedPhotos: 0,
    engagement: { replies: 0, encouragements: 0, peopleWithMutes: 0 },
  });
  assert.deepEqual(snapshot([{ ...first, checkins: [photo('ana')] }, ...groups.slice(1)]).completion, { eligible: 3, reached: 0 });
  assert.equal(snapshot([first, second, open]).completion, null, 'the local end date has not yet passed');
});

test('suppresses each population with too few people and nonzero events with too few authors', () => {
  const small = ['a', 'b', 'c'].map(id => group(id, 'ana', ['ana', 'bia'], { collectiveGoalDays: 1 }));
  assert.deepEqual(snapshot(small), { generatedAt: NOW, participation: null, completion: null, rejectedPhotos: null, engagement: noCounts });
  const open = group('open', 'caio', ['caio', 'davi', 'host'], {
    collectiveGoalDays: 1, endDate: '2026-12-13', checkins: [photo('caio', { status: 'rejected' }), photo('davi', { status: 'rejected' })],
  });
  const result = snapshot([...small, open], [{ challengeId: 'open', userId: 'caio', mutedUserId: 'host' }]);
  assert.equal(result.participation.memberships, 9);
  assert.equal(result.completion, null, 'three eligible groups still share only two people');
  assert.equal(result.rejectedPhotos, null);
  assert.deepEqual(result.engagement, { replies: 0, encouragements: 0, peopleWithMutes: null });
});

test('counts only current visible replies, all saved reactions, and distinct accounts with explicit mutes', () => {
  const comment = (id, userId, parentId) => ({ id, userId, parentId, get text() { throw new Error('metrics must not read comment text'); } });
  const reactions = [{ userId: 'ana', reaction: 'like' }, { userId: 'bia', reaction: 'cheer' }, { userId: 'caio', reaction: 'together' },
    { userId: 'deleted', reaction: 'cheer' }, { userId: 'disabled', reaction: 'like' }, { userId: 'davi', reaction: 'like' }];
  const comments = [comment('root-ana', 'ana'), comment('root-host', 'host'), comment('root-davi', 'davi'),
    comment('reply-bia', 'bia', 'root-ana'), comment('reply-caio', 'caio', 'root-ana'), comment('reply-ana', 'ana', 'root-host'),
    comment('blocked-parent', 'bia', 'root-davi'), comment('missing-parent', 'caio', 'removed'), comment('disabled', 'disabled', 'root-host')];
  const publicPhoto = photo('host', { shareWithGroup: true, reactions, comments });
  const members = ['host', 'ana', 'bia', 'caio', 'davi', 'disabled'];
  const saved = group('shared', 'host', members, {
    blocks: [{ from: 'host', to: 'davi' }],
    checkins: [publicPhoto, { ...publicPhoto, shareWithGroup: false }, { ...publicPhoto, audienceLocked: true },
      ...['ana', 'bia', 'caio', 'deleted'].map(userId => photo(userId, { status: 'rejected' }))],
  });
  const elsewhere = group('elsewhere', 'host', members);
  const mute = (userId, mutedUserId, challengeId = 'shared') => ({ challengeId, userId, mutedUserId });
  const mutes = [mute('ana', 'bia'), mute('ana', 'caio'), mute('ana', 'host', 'elsewhere'), mute('bia', 'caio'), mute('caio', 'host'),
    mute('host', 'davi'), mute('davi', 'host'), mute('disabled', 'bia'), mute('bia', 'deleted'), mute('host', 'caio', 'missing')];
  const result = snapshot([saved, elsewhere], mutes);
  assert.equal(result.rejectedPhotos, 3);
  assert.deepEqual(result.engagement, { replies: 3, encouragements: 3, peopleWithMutes: 3 });

  const reduced = { ...saved,
    blocks: [...saved.blocks, { from: 'host', to: 'caio' }],
    checkins: saved.checkins.filter(checkin => checkin.status !== 'rejected' || checkin.userId !== 'caio'),
  };
  const after = snapshot([reduced, elsewhere], mutes);
  assert.equal(after.rejectedPhotos, null);
  assert.deepEqual(after.engagement, noCounts);
});
