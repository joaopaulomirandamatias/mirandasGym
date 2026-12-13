import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNoticeReturns, NOTICE_RETURN_WINDOW } from '../challenges/notice-returns.js';
import { createChallengeRoutes } from '../challenges/routes.js';
import { createChallengeStore, withoutMember } from '../challenges/store.js';

const DAY = 86_400_000;
const WHEN = Date.parse('2026-12-13T02:00:00Z');
const PEOPLE = ['ana', 'bia', 'caio'];
const scope = (userId = 'ana', challengeId = 'one', actorIds = ['host']) => ({
  challengeId, userId, actorIds, joinedAt: WHEN - DAY, epoch: 0,
});
const proof = { kind: 'inbox', eventId: 'reaction-inbox' };
const valid = ticket => ({ key: 'reaction:photo', actorIds: ticket.actorIds, joinedAt: ticket.joinedAt, epoch: ticket.epoch });
const outcome = { activeAccounts: 4, returned: true };

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-notice-return-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'challenges', 'notice-returns.json');
  let at = WHEN;
  let returns = createNoticeReturns({ dataDir, now: () => at });
  return {
    dataDir, file, get returns() { return returns; }, now: () => at, at: value => { at = value; },
    restart: () => { returns = createNoticeReturns({ dataDir, now: () => at }); },
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  };
}

test('tickets are opaque, scope-bound, atomic with their episode, and survive restart while usable', t => {
  const f = fixture(t);
  const receipt = f.returns.issue({ ...scope(), proof });
  assert.match(receipt, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), new RegExp(receipt));
  f.restart();
  const consume = (userId = 'ana', challengeId = 'one', validate = valid) => f.returns.redeem({ userId, challengeId, receipt }, validate);
  assert.equal(consume('bia'), false);
  assert.equal(consume('ana', 'two'), false);
  fs.mkdirSync(f.file + '.tmp');
  assert.throws(() => consume(), { status: 503, code: 'challenge-storage' });
  fs.rmdirSync(f.file + '.tmp');
  f.restart();
  assert.equal(consume(), true);
  assert.equal(consume(), false);
  assert.deepEqual(f.saved().tickets, []);
  assert.deepEqual(f.saved().episodes, [{ ...scope(), openedAt: WHEN }]);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /reaction:photo|reaction-inbox/);
});

test('expiry, revalidation and proof bounds reject stale sources and remove them on prune', t => {
  const f = fixture(t);
  assert.equal(f.returns.issue({ ...scope(), proof: { ...proof, text: 'extra' } }), null);
  assert.equal(f.returns.open({ ...scope(), key: 'one' }), true);
  const redeem = (receipt, validate) => f.returns.redeem({ userId: 'ana', challengeId: 'one', receipt }, validate);
  const rejoined = f.returns.issue({ ...scope(), proof });
  assert.equal(redeem(rejoined, ticket => ({ ...valid(ticket), joinedAt: WHEN })), false);
  assert.equal(redeem(rejoined, valid), false);
  const replaced = f.returns.issue({ ...scope(), proof });
  assert.equal(redeem(replaced, ticket => ({ ...valid(ticket), actorIds: ['other'] })), false);
  const weekly = { kind: 'weekly', weekStart: '2026-12-07', candidateKind: 'collective-milestone', candidateEpoch: 0 };
  const expired = f.returns.issue({ ...scope(), actorIds: [], proof: weekly });
  f.at(WHEN + 2 * DAY);
  assert.equal(redeem(expired, () => assert.fail('expired receipt was validated')), false);
  f.returns.prune();
  assert.deepEqual(f.saved().tickets, []);
  assert.equal(f.saved().episodes.length, 1);
  f.at(WHEN + 30 * DAY);
  assert.equal(f.returns.report(() => assert.fail('expired episode was resolved')), null);
  f.returns.prune();
  assert.deepEqual(f.saved(), { version: 1, tickets: [], sources: [], episodes: [] });
});

test('duplicate notices and receipts never extend or create overlapping return windows', t => {
  const f = fixture(t);
  for (const id of PEOPLE) assert.equal(f.returns.open({ ...scope(id), key: 'first' }), true);
  f.at(WHEN + DAY);
  assert.equal(f.returns.open({ ...scope(), key: 'second' }), false);
  const duplicate = f.returns.issue({ ...scope(), proof });
  const redeem = receipt => f.returns.redeem({ challengeId: 'one', userId: 'ana', receipt }, valid);
  assert.equal(redeem(duplicate), false, 'a push opening cannot stretch the inbox window');
  f.at(WHEN + NOTICE_RETURN_WINDOW - 1);
  assert.equal(f.returns.report(() => assert.fail('resolved an incomplete window')), null);
  f.at(WHEN + NOTICE_RETURN_WINDOW);
  assert.deepEqual(f.returns.report(() => outcome), { eligible: 3, returned: 3 });
  assert.equal(f.returns.report(row => ({ ...outcome, returned: row.userId !== 'ana' })), null);
  assert.equal(f.returns.open({ ...scope(), key: 'first' }), false);
  assert.equal(f.returns.open({ ...scope(), key: 'second' }), false);
  assert.equal(redeem(f.returns.issue({ ...scope(), proof })), false, 'another receipt for the same notice is still a duplicate');
  assert.equal(f.returns.open({ ...scope(), key: 'third' }), true);
  f.at(WHEN + 2 * NOTICE_RETURN_WINDOW);
  assert.deepEqual(f.returns.report(() => outcome), { eligible: 4, returned: 4 });
  assert.deepEqual(f.returns.report(() => ({ ...outcome, returned: false })), { eligible: 4, returned: 0 });
});

test('bilateral block, departure, and group removal purge tickets, source keys and episodes', t => {
  const f = fixture(t);
  for (const entry of [scope('ana', 'one', ['bia']), scope('bia', 'one', ['ana']), scope('caio', 'one', ['ana']), scope('ana', 'two', ['bia'])]) {
    f.returns.open({ ...entry, key: 'notice' });
    f.returns.issue({ ...entry, proof });
  }
  const scopes = () => f.saved().episodes.map(row => `${row.challengeId}/${row.userId}`);
  f.returns.purge({ challengeId: 'one', userId: 'ana', otherUserId: 'bia' });
  assert.deepEqual(scopes(), ['one/caio', 'two/ana']);
  assert.equal(f.saved().tickets.length, 2);
  assert.equal(f.saved().sources.length, 2);
  f.returns.purge({ challengeId: 'one', userId: 'ana' });
  assert.deepEqual(scopes(), ['two/ana']);
  f.returns.purge({ userId: 'bia' });
  assert.deepEqual(scopes(), []);
  const groupOnly = scope('ana', 'two', []);
  f.returns.open({ ...groupOnly, key: 'another' });
  f.returns.issue({ ...groupOnly, proof });
  f.returns.purge({ challengeId: 'two' });
  assert.deepEqual(f.saved(), { version: 1, tickets: [], sources: [], episodes: [] });
});

function challengeFixture(t, challenge = {}) {
  const fixtureData = fixture(t);
  const { dataDir, now } = fixtureData;
  const users = new Map(['host', ...PEOPLE].map(id => [id, { id }]));
  const blocks = [];
  const store = createChallengeStore(dataDir, now);
  const seed = { id: 'one', organizerId: 'host', startDate: '2026-12-01', endDate: '2026-12-19', timeZone: 'America/Sao_Paulo',
    checkins: [], members: [...users.keys()].map(userId => ({ userId, joinedAt: WHEN - DAY })), ...challenge };
  store.save(seed);
  let challenges;
  const restartRoutes = () => {
    challenges?.stop();
    challenges = createChallengeRoutes({ dataDir, now, userById: id => users.get(id), readBody: async req => req.body,
      readSession: req => users.get(req.userId), json: (_res, status, body) => ({ status, body }),
      onNoticeBlock: (...ids) => { blocks.push(ids); } });
  };
  restartRoutes();
  t.after(() => challenges.stop());
  const context = (viewerId = 'ana', actorIds = ['host'], epoch) =>
    challenges.social.noticeReturnContext({ challengeId: 'one', viewerId, actorIds, epoch });
  const modify = change => {
    const next = createChallengeStore(dataDir, now);
    next.save(change(next.read()[0]));
    restartRoutes();
  };
  const relation = (userId, otherId, operation) =>
    challenges.routes['POST /api/challenges/relationship']({ userId, headers: {}, url: '/api/challenges/relationship',
      body: { id: 'one', userId: otherId, operation } });
  return { ...fixtureData, users, context, blocks, modify, relation, report: () => challenges.noticeReturnMetrics(fixtureData.returns) };
}

const checkin = (userId, createdAt, status = 'approved') => ({
  id: randomBytes(16).toString('base64url'), userId, createdAt, status, day: '2026-12-15', shareWithGroup: false,
});

test('completed group windows count current approved check-ins strictly after opening and through the deadline', t => {
  const f = challengeFixture(t);
  assert.deepEqual(f.context(), { joinedAt: WHEN - DAY, epoch: 0 });
  for (const id of PEOPLE) assert.equal(f.returns.open({ ...scope(id), ...f.context(id), key: 'event' }), true);
  f.at(WHEN + NOTICE_RETURN_WINDOW);
  f.modify(group => ({ ...group, checkins: [
    checkin('ana', WHEN), checkin('ana', WHEN + NOTICE_RETURN_WINDOW),
    checkin('bia', WHEN + 1), checkin('caio', WHEN + DAY),
  ] }));
  assert.deepEqual(f.report(), { eligible: 3, returned: 3 });
  f.modify(group => ({ ...group, checkins: [
    checkin('ana', WHEN), checkin('ana', WHEN + NOTICE_RETURN_WINDOW + 1),
    checkin('bia', WHEN + 1, 'rejected'), checkin('caio', WHEN + DAY, 'pending'),
  ] }));
  assert.deepEqual(f.report(), { eligible: 3, returned: 0 });
  f.users.get('host').disabled = true;
  assert.equal(f.report(), null);
});

test('block, unblock or rejoining cannot revive an earlier epoch, even if analytics cleanup did not run', async t => {
  const f = challengeFixture(t);
  for (const id of PEOPLE) assert.equal(f.returns.open({ ...scope(id), ...f.context(id), key: 'event' }), true);
  assert.equal((await f.relation('ana', 'host', 'block')).status, 200);
  assert.equal((await f.relation('ana', 'host', 'block')).status, 200);
  assert.deepEqual(f.blocks, [['one', 'ana', 'host']]);
  assert.equal(f.context(), null);
  assert.equal((await f.relation('ana', 'host', 'unblock')).status, 200);
  assert.equal(f.context('ana', ['host'], 0), null);
  assert.deepEqual(f.context(), { joinedAt: WHEN - DAY, epoch: 1 });
  assert.deepEqual(f.context('bia', ['host'], 0), { joinedAt: WHEN - DAY, epoch: 0 });
  f.modify(group => withoutMember(group, 'bia'));
  f.at(WHEN + 1);
  f.modify(group => ({ ...group, members: [...group.members, { userId: 'bia', joinedAt: WHEN + 1 }] }));
  assert.equal(f.context('bia', ['host'], 0), null);
  assert.deepEqual(f.context('bia', ['host']), { joinedAt: WHEN + 1, epoch: 2 });
  f.at(WHEN + NOTICE_RETURN_WINDOW);
  assert.equal(f.report(), null);
});

test('the last eligible instant is determined in the group timezone', t => {
  const f = challengeFixture(t);
  f.at(Date.parse('2026-12-13T02:59:59.999Z'));
  assert.ok(f.context());
  f.at(Date.parse('2026-12-13T03:00:00Z'));
  assert.equal(f.context(), null, 'the window would end after the challenge in São Paulo');
});
