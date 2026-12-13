import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuddyMetrics } from '../coach/buddy/metrics.js';

const generatedAt = Date.parse('2026-12-13T12:00:00Z');
const from = generatedAt - 30 * 86_400_000;
const chat = fields => ({ kind: 'chat', createdAt: from, conversationStarted: false, ...fields });
const analysis = rating => ({ kind: 'analysis', createdAt: from, conversationStarted: false, completedAt: generatedAt, rating });
const report = activities => createBuddyMetrics({
  accountIds: () => Object.keys(activities), readActivity: async id => activities[id], now: () => generatedAt
})();

test('starts and completions use their own inclusive boundaries, and analysis contributes only to ratings', async () => {
  const rows = [
    chat({ conversationStarted: true, completedAt: generatedAt, rating: 'useful', text: 'Detail never reported' }),
    chat({ createdAt: from - 1, conversationStarted: true, completedAt: from, rating: 'not-useful' }),
    chat({ createdAt: generatedAt, conversationStarted: true, completedAt: generatedAt + 1, rating: 'useful' }),
    { ...analysis('useful'), createdAt: from - 1 },
    chat({ createdAt: from - 2, completedAt: from - 1, rating: 'useful' }),
    chat({ createdAt: generatedAt + 1, conversationStarted: true }),
    { ...analysis('useful'), completedAt: undefined },
  ];
  assert.deepEqual(await report({ a: rows, b: rows, c: rows }), {
    generatedAt, from, partial: false,
    usage: { conversationsStarted: 6, repliesCompleted: 6 },
    usefulness: { rated: 9, useful: 6 },
  });
});

test('usage needs distinct active accounts, and a small nonzero cell suppresses both counts', async t => {
  const active = [chat()];
  assert.deepEqual((await report({ a: active, b: active, c: active })).usage, {
    conversationsStarted: 0, repliesCompleted: 0,
  });
  assert.equal((await report({ a: active, b: active, analysis: [analysis('useful')] })).usage, null);

  for (const entry of [chat({ conversationStarted: true }), chat({ completedAt: generatedAt })]) {
    await t.test(entry.conversationStarted ? 'small starter cell' : 'small completed reply cell', async () => {
      assert.equal((await report({ a: [entry, entry, entry], b: [entry], c: active })).usage, null);
    });
  }
  const metrics = createBuddyMetrics({
    accountIds: () => ['a', 'a', 'b'],
    readActivity: async () => active,
    now: () => generatedAt,
  });
  assert.equal((await metrics()).usage, null);
});

test('usefulness hides a small nonempty side and reports zero only with enough voters', async () => {
  const yes = analysis('useful');
  const no = analysis('not-useful');
  assert.equal((await report({ a: [yes, no, no, no], b: [yes], c: [yes] })).usefulness, null);
  assert.equal((await report({ a: [no, yes], b: [no, yes], c: [no] })).usefulness, null);
  assert.equal((await report({ a: [no], b: [no], c: [] })).usefulness, null);
  assert.deepEqual((await report({ a: [no], b: [no], c: [no] })).usefulness, { rated: 3, useful: 0 });
  assert.deepEqual((await report({ a: [yes], b: [yes], c: [yes] })).usefulness, { rated: 3, useful: 3 });
});

test('deleted accounts contribute neither results nor storage errors when removed during a different read', async () => {
  const accounts = new Set(['a', 'b', 'removed', 'unreadable-removed', 'c']);
  const { promise: blocked, resolve: started } = Promise.withResolvers();
  const { promise: released, resolve: release } = Promise.withResolvers();
  const row = chat({ conversationStarted: true, completedAt: generatedAt, rating: 'useful' });
  const summary = createBuddyMetrics({
    accountIds: () => accounts,
    async readActivity(id) {
      if (id === 'unreadable-removed') throw new Error('unreadable');
      if (id === 'c') { started(); await released; }
      return [row];
    },
    now: () => generatedAt,
  });
  const pending = summary();
  await blocked;
  accounts.delete('removed');
  accounts.delete('unreadable-removed');
  release();
  assert.deepEqual(await pending, {
    generatedAt, from, partial: false,
    usage: { conversationsStarted: 3, repliesCompleted: 3 }, usefulness: { rated: 3, useful: 3 },
  });
});

test('a read failure for an existing account yields a partial report and does not drop the other accounts', async () => {
  const metrics = createBuddyMetrics({
    accountIds: () => ['a', 'b', 'c', 'unreadable'],
    async readActivity(id) {
      if (id === 'unreadable') throw new Error('unreadable');
      return [chat({ conversationStarted: true, completedAt: generatedAt })];
    },
    now: () => generatedAt,
  });
  assert.deepEqual(await metrics(), {
    generatedAt, from, partial: true, usage: { conversationsStarted: 3, repliesCompleted: 3 }, usefulness: null,
  });
});

test('simultaneous requests share one sequential scan at a fixed instant and later requests read afresh', async () => {
  const { promise: released, resolve: release } = Promise.withResolvers();
  let clock = generatedAt;
  const calls = [];
  const metrics = createBuddyMetrics({
    accountIds: () => ['a', 'b'],
    async readActivity(id, at) { calls.push([id, at]); await released; return []; },
    now: () => clock,
  });
  const first = metrics();
  clock++;
  assert.equal(metrics(), first);
  assert.deepEqual(calls, [['a', generatedAt]]);
  release();
  assert.equal((await first).generatedAt, generatedAt);
  assert.equal((await metrics()).generatedAt, clock);
  assert.deepEqual(calls, [['a', generatedAt], ['b', generatedAt], ['a', clock], ['b', clock]]);
});
