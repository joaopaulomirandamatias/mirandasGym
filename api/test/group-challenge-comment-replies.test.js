import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChallengeError } from '../challenges/limits.js';
import { createSocialRoutes } from '../challenges/social-routes.js';
import { memberView, validSocialData, visibleComment } from '../challenges/social.js';
import { createChallengeStore, withoutMember } from '../challenges/store.js';

const token = () => randomBytes(16).toString('base64url');
const organizer = 'organizer';
const alice = 'alice';
const bob = 'bob';
const carol = 'carol';
const unavailable = () => new ChallengeError(404, 'challenge-not-found', 'Indisponível');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-comment-replies-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const id = token();
  const checkins = [token(), token()].map(id => ({ id, userId: organizer, status: 'approved', shareWithGroup: true, day: '2026-12-05' }));
  const [checkin, other] = checkins;
  const events = [];
  let store = createChallengeStore(directory);
  let time = 0;
  store.save({ id, organizerId: organizer, members: [organizer, alice, bob, carol].map(userId => ({ userId })), checkins });
  const group = () => store.read()[0];
  const viewerOf = (value, uid) => memberView(value, uid, () => true);
  const makeRoutes = () => createSocialRoutes({
    store, viewerOf, notFound: unavailable, token, now: () => ++time,
    guard: (_action, handle) => handle,
    json: (_res, status, data) => ({ status, data }),
    text: value => value.trim(), person: id => ({ id, name: id }),
    canReadPhoto: () => true, viewCheckin: (_group, value) => value, publishIfChanged: () => {},
    groupOf(challengeId, userId) {
      const value = group();
      if (challengeId !== id || !value.members.some(member => member.userId === userId)) throw unavailable();
      return value;
    },
    openCheckin(value, checkinId) {
      const found = value.checkins.find(row => row.id === checkinId);
      if (!found) throw unavailable();
      return found;
    },
    requireOrganizer(_value, uid) { if (uid !== organizer) throw unavailable(); },
    relationshipsFor: viewer => viewer.relationships(),
    interaction(kind, _group, stored, actorId, commentId, detail) {
      assert.ok(group().checkins.find(row => row.id === stored.id).comments.some(row => row.id === commentId));
      events.push({ kind, actorId, commentId, ...detail });
    },
  });
  let routes = makeRoutes();
  function request(method, endpoint, actor, args = {}, target = checkin.id) {
    const input = { id, checkinId: target, ...args };
    try { return routes[`${method} /api/challenges/${endpoint}`]({ user: { id: actor }, body: input, query: new URLSearchParams(input) }); }
    catch (error) {
      if (!(error instanceof ChallengeError)) throw error;
      return { status: error.status, data: { code: error.code } };
    }
  }
  return {
    events, group, request,
    restart() { store = createChallengeStore(directory); routes = makeRoutes(); },
    removeMember(uid) { store.save(withoutMember(group(), uid)); },
    post: (actor, args, target) => request('POST', 'comment', actor, args, target),
    list: (actor, args) => request('GET', 'comments', actor, args).data,
    other: other.id,
    see: (actor, id) => visibleComment(group().checkins[0], viewerOf(group(), actor), id),
  };
}

test('a reply persists, replays once, and can only reference a visible root of the same thread', t => {
  const f = fixture(t);
  const parent = f.post(alice, { text: 'Bom treino' }).data.comment;
  const second = f.post(carol, { text: 'Outro assunto' }).data.comment;
  const elsewhere = f.post(alice, { text: 'Outro check-in' }, f.other).data.comment;
  const input = { parentId: parent.id, requestId: 'reply-request-1', text: 'Obrigado!' };
  const initial = f.post(bob, { ...input, userId: carol });
  const reply = initial.data.comment;
  assert.equal(initial.status, 201);
  assert.equal(initial.data.commentCount, 3);
  assert.equal(reply.user.id, bob);
  assert.equal(reply.parentId, parent.id);
  f.restart();
  assert.deepEqual(f.post(bob, input), { status: 200, data: initial.data });
  assert.deepEqual(f.events.filter(event => event.kind === 'reply'), [
    { kind: 'reply', actorId: bob, commentId: reply.id, ownerId: alice, parentId: parent.id },
  ]);
  assert.equal(f.post(bob, { ...input, text: 'Novo texto' }).status, 409);
  assert.equal(f.post(bob, { ...input, parentId: second.id }).status, 409);
  assert.equal(f.post(bob, { ...input, parentId: elsewhere.id }).data.code, 'challenge-comment-parent');
  assert.equal(f.post(bob, { ...input, parentId: reply.id, requestId: 'another-attempt' }).data.code, 'challenge-comment-depth');
  assert.equal(f.post(bob, { text: 'Sem tentativa', parentId: parent.id }).status, 400);
  assert.equal(f.post(alice, { ...input, requestId: 'author-own-reply' }).status, 201);
  assert.equal(f.events.filter(event => event.kind === 'reply').length, 1);
});

test('a non-author cannot remove a branch; an author can remove replies absent from the loaded page', t => {
  const f = fixture(t);
  const parent = f.post(alice, { text: 'Pai' }).data.comment;
  for (let i = 0; i < 20; i++) assert.equal(f.post(carol, { text: `Comentário ${i}` }).status, 201);
  const input = { text: 'Resposta na página seguinte', parentId: parent.id, requestId: 'page-reply-01' };
  const reply = f.post(bob, input).data.comment;
  assert.equal(f.list(alice).comments.some(row => row.id === reply.id), false);
  assert.ok(f.list(alice, { offset: 20 }).comments.some(row => row.id === reply.id));
  const remove = actor => f.request('DELETE', 'comment', actor, { commentId: parent.id });
  assert.equal(remove(carol).data.commentCount, 22);
  assert.equal(remove(alice).data.commentCount, 20);
  assert.equal(remove(alice).data.commentCount, 20);
  f.restart();
  assert.equal(f.see(organizer, reply.id), null);
  assert.equal(f.post(bob, input).status, 404);
  assert.equal(f.post(bob, { text: input.text, requestId: input.requestId }).status, 409);
});

test('blocking the parent restricts reading, reporting and the moderation preview for its descendants', t => {
  const f = fixture(t);
  const parent = f.post(alice, { text: 'Comentário a revisar' }).data.comment;
  const reply = f.post(bob, { text: 'Resposta a revisar', parentId: parent.id, requestId: 'moderated-reply' }).data.comment;
  const report = id => f.request('POST', 'report', carol, { commentId: id, reason: 'abuse' });
  assert.equal(report(parent.id).status, 200);
  assert.equal(report(reply.id).status, 200);
  assert.equal(f.request('POST', 'relationship', alice, { operation: 'block', userId: carol }).status, 200);
  assert.equal(f.request('POST', 'relationship', alice, { operation: 'block', userId: organizer }).status, 200);
  assert.deepEqual(f.list(carol).comments, []);
  assert.equal(f.see(carol, reply.id), null);
  assert.equal(report(reply.id).status, 404);
  const queue = () => f.request('GET', 'reports', organizer).data.reports;
  const restricted = queue().find(row => row.commentId === reply.id);
  assert.equal(restricted.restricted, true);
  assert.equal(restricted.comment, undefined);
  const rootReport = queue().find(row => row.commentId === parent.id);
  assert.equal(f.request('POST', 'moderate', organizer, { action: 'hide', reportId: rootReport.id }).status, 200);
  assert.deepEqual(queue(), []);
  assert.deepEqual(f.list(bob).comments, []);
});

test('withdrawing the photo or removing a parent author removes replies from the durable conversation', t => {
  const f = fixture(t);
  const parent = f.post(alice, { text: 'Comentário' }).data.comment;
  const input = { text: 'Uma resposta', parentId: parent.id, requestId: 'remove-member-reply' };
  const reply = f.post(bob, input).data.comment;
  assert.equal(f.request('PATCH', 'audience', organizer, { shareWithGroup: false }).status, 200);
  assert.equal(f.see(bob, reply.id), null);
  assert.equal(f.request('PATCH', 'audience', organizer, { shareWithGroup: true }).status, 200);
  assert.deepEqual(f.list(bob).comments, []);
  const newParent = f.post(alice, { text: 'Novo comentário' }).data.comment;
  const next = f.post(bob, { ...input, parentId: newParent.id, requestId: 'another-new-reply' }).data.comment;
  f.removeMember(alice);
  f.restart();
  assert.deepEqual(f.list(bob).comments, []);
  assert.equal(f.see(bob, next.id), null);
  assert.ok(validSocialData(f.group()));
});
