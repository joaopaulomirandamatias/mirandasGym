import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createChallengeAlerts } from '../challenges/alerts.js';
import { createChallengeRoutes } from '../challenges/routes.js';
import { createChallengeStore } from '../challenges/store.js';

const token = () => randomBytes(16).toString('base64url');
const owner = 'owner';
const parent = 'parent';
const member = 'member';
const follower = 'follower';
const outsider = 'outsider';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-conversation-'));
  const id = token();
  const checkinId = token();
  const users = new Map([owner, parent, member, follower, outsider].map(id => [id, { id, name: `Nome ${id}` }]));
  const states = new Map();
  const delivered = [];
  const errors = [];
  const eventsPath = path.join(dataDir, 'challenges', 'activity-alerts.json');
  let at = Date.parse('2026-12-05T19:00:00Z');
  const now = () => at;
  createChallengeStore(dataDir, now).save({ id, title: 'Turma teste', rules: 'Exercício em grupo', organizerId: owner, timeZone: 'UTC',
    startDate: '2026-12-01', endDate: '2026-12-31',
    members: [owner, parent, member, follower].map(userId => ({ userId })),
    checkins: [{ id: checkinId, userId: owner, day: '2026-12-05', createdAt: at, status: 'approved', shareWithGroup: true }] });
  const options = { dataDir, now, userById: uid => users.get(uid), readState: uid => states.get(uid),
    readSession: req => users.get(req.actor), readBody: req => req.body,
    json: (_res, status, data) => ({ status, data }) };
  let app, alerts;
  const restart = () => {
    app?.stop(); alerts?.stop();
    app = createChallengeRoutes({ ...options, onSocialEvent: event => alerts.record(event) });
    alerts = createChallengeAlerts({ ...options, social: app.social, browserTarget: userId => `browser-${userId}`,
      sendPush: (userId, payload) => delivered.push({ userId, payload }), onError: error => errors.push(error) });
  };
  restart();
  t.after(() => { app.stop(); alerts.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  async function call(method, route, actor, input = {}) {
    const body = { id, ...input };
    const endpoint = `/api/challenges/${route}`;
    const key = `${method} ${endpoint}`;
    const handle = app.routes[key] ?? alerts.routes[key];
    assert.ok(handle, key);
    return handle({ actor, url: `${endpoint}?${new URLSearchParams(body)}`, body, headers: {} }, {});
  }
  const inbox = async actor => {
    const reply = await call('GET', 'alerts', actor);
    assert.equal(reply.status, 200);
    return reply.data.items;
  };
  let requests = 0;
  return { call, inbox, delivered, errors, states, restart, checkinId, eventsPath,
    snapshot: () => JSON.parse(fs.readFileSync(eventsPath, 'utf8')),
    advance(minutes) { at += minutes * 60000; },
    tick: () => alerts.tick(),
    following: (actor, following) => call('PATCH', 'conversation', actor, { checkinId, following }),
    comments: actor => call('GET', 'comments', actor, { checkinId }),
    block: (actor, userId, operation = 'block') => call('POST', 'relationship', actor, { userId, operation }),
    post: (actor, args = {}) => call('POST', 'comment', actor, { checkinId, text: 'Mensagem fictícia restrita',
      requestId: `comment-req-${++requests}`, ...args }),
  };
}

test('watching is private and forwards future messages just once per direct or following recipient', async t => {
  const f = fixture(t);
  const firstRequest = { requestId: 'before-following' };
  const original = await f.post(parent, firstRequest);
  assert.equal(original.status, 201);
  assert.deepEqual(await f.inbox(follower), []);
  assert.equal((await f.following(outsider, true)).status, 404);
  assert.equal((await f.following(follower, 'true')).status, 400);
  assert.equal((await f.call('PATCH', 'conversation', follower, { checkinId: f.checkinId, following: true, userId: parent })).status, 400);
  assert.deepEqual((await f.following(follower, true)).data, { followingConversation: true });
  assert.equal((await f.following(owner, true)).status, 200);
  assert.equal((await f.following(parent, true)).status, 200);
  assert.equal((await f.comments(member)).data.followingConversation, false);
  f.restart();
  assert.equal((await f.post(parent, firstRequest)).status, 200);
  assert.deepEqual(await f.inbox(follower), []);
  const input = { requestId: 'retry-comment-exact' };
  const comment = await f.post(member, input);
  assert.equal((await f.post(member, input)).status, 200);
  assert.equal(comment.status, 201);
  assert.equal((await f.inbox(follower)).length, 1);
  assert.equal((await f.inbox(owner)).filter(item => item.actor === 'Nome member').length, 1);
  await f.following(follower, true);
  assert.equal((await f.inbox(follower)).length, 1, 'idempotent follow keeps the existing subscription');

  const reply = await f.post(member, { parentId: original.data.comment.id, requestId: 'retry-reply-exact' });
  assert.equal(reply.status, 201);
  assert.equal((await f.post(member, { parentId: original.data.comment.id, requestId: 'retry-reply-exact' })).status, 200);
  const [direct] = (await f.inbox(parent)).filter(item => item.kind === 'reply');
  assert.equal(direct.text, 'Respondeu ao seu comentário.');
  const following = (await f.inbox(follower)).filter(item => item.kind === 'reply');
  assert.equal(following.length, 1);
  assert.equal(following[0].id, direct.id);
  assert.match(following[0].text, /conversa que você acompanha/);
  assert.equal(JSON.stringify(following).includes('subscriptionId'), false);
  assert.equal(JSON.stringify((await f.comments(member)).data).includes('conversationFollowers'), false);

  const ownReply = await f.post(parent, { parentId: original.data.comment.id });
  assert.equal(ownReply.status, 201);
  assert.equal((await f.inbox(parent)).filter(item => item.kind === 'reply').length, 1);
  assert.equal((await f.inbox(follower)).filter(item => item.kind === 'reply').length, 2, 'self-replies still reach other subscribers');
});

test('unfollowing cancels only subscriber push and keeps the direct notice for the same message', async t => {
  const f = fixture(t);
  for (const actor of [owner, follower]) {
    await f.following(actor, true);
    assert.equal((await f.call('PATCH', 'alerts/preference', actor, { delivery: 'immediate', pushKinds: ['comment'] })).status, 200);
  }
  await f.post(member);
  assert.equal((await f.inbox(follower)).length, 1);
  for (const actor of [owner, follower]) await f.following(actor, false);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner]);
  assert.deepEqual(Object.keys(f.delivered[0].payload).sort(), ['body', 'challengeId', 'tag', 'title']);
  assert.doesNotMatch(f.delivered[0].payload.body, /Nome|restrita/);
  assert.equal((await f.inbox(owner)).length, 1);
  assert.deepEqual(await f.inbox(follower), []);
  await f.following(follower, true);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner]);
  assert.deepEqual(await f.inbox(follower), []);

  f.advance(16);
  f.states.set(follower, { reminderPolicy: { quiet: { on: true, from: '19:00', to: '20:00', timeZone: 'UTC' } } });
  await f.post(member);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner, owner]);
  f.states.set(follower, { reminderPolicy: { pauseUntil: Date.parse('2026-12-05T21:00:00Z') } });
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner, owner]);
  f.states.delete(follower);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner, owner, follower]);
  assert.deepEqual(f.errors, []);
});

test('conversation subscriptions use the same daily digest and comment category', async t => {
  const f = fixture(t);
  await f.following(follower, true);
  const preference = input => f.call('PATCH', 'alerts/preference', follower, input);
  assert.equal((await preference({ delivery: 'daily', pushKinds: ['reaction'] })).status, 200);
  await f.post(member);
  await f.tick();
  assert.deepEqual(f.delivered, []);
  await preference({ pushKinds: ['comment'] });
  await f.tick();
  assert.deepEqual(f.delivered, [], 're-enabling comments does not push the older message');
  await f.post(member);
  await f.post(parent);
  await f.tick();
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].payload.body, /resumo/);
  f.advance(16);
  await f.post(member);
  await f.tick();
  assert.equal(f.delivered.length, 1);
});

test('a blocked reply author or ancestor removes subscriber eligibility permanently for that message', async t => {
  const f = fixture(t);
  const original = (await f.post(parent)).data.comment;
  await f.following(follower, true);
  await f.post(member, { parentId: original.id });
  assert.equal((await f.inbox(follower)).filter(item => item.kind === 'reply').length, 1);
  await f.block(parent, follower);
  assert.equal((await f.comments(follower)).data.followingConversation, true, 'a block of a commenter does not revoke following the check-in');
  assert.deepEqual(await f.inbox(follower), []);
  await f.post(member, { parentId: original.id });
  await f.block(parent, follower, 'unblock');
  assert.deepEqual(await f.inbox(follower), [], 'unblocking cannot replay messages from before or during the block');
  await f.post(member, { parentId: original.id });
  assert.equal((await f.inbox(follower)).filter(item => item.kind === 'reply').length, 1);
});

test('a block cancels a pending direct reply push after unblocking and restarting', async t => {
  const f = fixture(t);
  assert.equal((await f.call('PATCH', 'alerts/preference', parent, { delivery: 'immediate', pushKinds: ['comment'] })).status, 200);
  const { id: parentId } = (await f.post(parent)).data.comment;
  assert.equal((await f.post(member, { parentId })).status, 201);
  assert.equal((await f.inbox(parent)).filter(item => item.kind === 'reply').length, 1);

  // The recipient loses access through the owner of the photo, even though the reply author is someone else.
  assert.equal((await f.block(parent, owner)).status, 200);
  assert.equal((await f.comments(parent)).status, 404);
  await f.tick();
  assert.deepEqual(f.delivered, []);
  assert.equal((await f.block(parent, owner, 'unblock')).status, 200);
  f.restart();

  assert.equal((await f.comments(parent)).status, 200);
  assert.equal((await f.inbox(parent)).filter(item => item.kind === 'reply').length, 1);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [], 'no push for a reply from before the block');

  f.advance(16);
  assert.equal((await f.post(member, { parentId })).status, 201);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [parent]);
  assert.deepEqual(f.errors, []);
});

test('a daily digest cannot resume a direct comment from before a block, including stored conversation epochs', async t => {
  const f = fixture(t);
  assert.equal((await f.call('PATCH', 'alerts/preference', owner, { delivery: 'daily', pushKinds: ['comment'] })).status, 200);
  await f.following(follower, true);
  assert.equal((await f.post(member)).status, 201);
  const beforeUpgrade = f.snapshot();
  assert.equal(beforeUpgrade.events[0].conversation.followers.length, 1);
  delete beforeUpgrade.events[0].directConversationEpoch;
  fs.writeFileSync(f.eventsPath, JSON.stringify(beforeUpgrade));
  f.restart();

  assert.equal((await f.block(owner, member)).status, 200);
  assert.deepEqual(await f.inbox(owner), []);
  assert.equal((await f.block(owner, member, 'unblock')).status, 200);
  assert.equal((await f.inbox(owner)).length, 1);
  await f.tick();
  assert.deepEqual(f.delivered, []);

  assert.equal((await f.post(member)).status, 201);
  await f.tick();
  assert.deepEqual(f.delivered.map(row => row.userId), [owner]);
  assert.deepEqual(f.errors, []);
});

test('withdrawal, blocks with the check-in owner and leaving revoke the subscription', async t => {
  const f = fixture(t);
  const audience = shareWithGroup => f.call('PATCH', 'audience', owner, { checkinId: f.checkinId, shareWithGroup });
  await f.following(follower, true);
  assert.equal((await audience(false)).status, 200);
  assert.equal((await f.comments(follower)).status, 404);
  assert.equal((await audience(true)).status, 200);
  assert.equal((await f.comments(follower)).data.followingConversation, false, 'revoking a photo with no comments still revokes following');
  await f.following(follower, true);
  await f.post(member);
  await f.block(owner, follower);
  assert.deepEqual(await f.inbox(follower), []);
  assert.equal((await f.following(follower, true)).status, 404);
  await f.block(owner, follower, 'unblock');
  assert.equal((await f.comments(follower)).data.followingConversation, false);
  await f.following(follower, true);
  assert.equal((await f.call('POST', 'leave', follower)).status, 200);
  const { data } = await f.call('POST', 'invite', owner);
  assert.equal((await f.call('POST', 'join', follower, { code: data.invite.code })).status, 200);
  f.restart();
  assert.equal((await f.comments(follower)).data.followingConversation, false);
  assert.deepEqual(await f.inbox(follower), []);
});

test('an incomplete journal subscription is ignored without hiding a valid direct notice', async t => {
  const f = fixture(t);
  await f.following(follower, true);
  await f.post(member);
  const stored = f.snapshot();
  assert.equal(stored.events[0].conversation.followers.length, 1);
  delete stored.events[0].conversation.followers;
  fs.writeFileSync(f.eventsPath, JSON.stringify(stored));
  f.restart();
  assert.deepEqual(await f.inbox(follower), []);
  assert.equal((await f.inbox(owner)).length, 1);
});
