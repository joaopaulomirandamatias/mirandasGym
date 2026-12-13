import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuddyMetrics } from '../coach/buddy/metrics.js';

const generatedAt = Date.parse('2026-12-13T12:00:00Z');
const from = generatedAt - 30 * 86_400_000;
const chat = fields => ({ kind: 'chat', createdAt: from, conversationStarted: false, ...fields });
const analysis = rating => ({ kind: 'analysis', createdAt: from, conversationStarted: false, completedAt: generatedAt, rating });
const report = (activities, pricingConfigured = false) => createBuddyMetrics({
  accountIds: () => Object.keys(activities), readActivity: async id => activities[id], now: () => generatedAt, pricingConfigured,
})();
const thirds = rows => ({ a: rows, b: rows, c: rows });
const provider = (at, { inputTokens = 101, outputTokens = 20, cachedInputTokens = 30, cacheWriteTokens = 0, nanos = 501 } = {}) => ({
  dispatchedAt: at,
  usage: { observedAt: at, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens },
  price: { version: 'fixture', costNanoUsd: nanos },
});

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
    pricingConfigured: false, cost: null, creditReconciliation: null,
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
    pricingConfigured: false, cost: null, creditReconciliation: null,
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
    pricingConfigured: false, cost: null, creditReconciliation: null,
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

test('cost uses real dispatch boundaries, includes failed chats and analyses, and rounds the aggregate once', async () => {
  const attempts = [
    chat({ createdAt: from - 1, provider: provider(from) }),
    { kind: 'analysis', createdAt: generatedAt, provider: provider(generatedAt, { nanos: 998 }) },
    chat({ provider: provider(from - 1) }),
    chat({ provider: provider(generatedAt + 1) }),
    chat({ completedAt: generatedAt, conversationStarted: true }),
  ];
  const metrics = await report(thirds(attempts), true);
  assert.deepEqual(metrics.cost, {
    attempts: 6, measuredAttempts: 6, pricedAttempts: 6, estimatedUsdMicros: 4,
    tokens: { input: 606, output: 120, cachedInput: 180, cacheWrite: 0 }, conversations: null,
  });
  assert.equal(metrics.pricingConfigured, true);
  assert.equal((await report({ a: attempts, b: attempts })).cost, null);
  assert.deepEqual((await report(thirds(attempts))).cost, metrics.cost, 'stored prices survive a disabled price configuration');
  assert.doesNotMatch(JSON.stringify(metrics), /fixture|dispatchedAt|NanoUsd|conversationId/);
});

test('a visible attempt base distinguishes real zero from private measured and priced coverage', async () => {
  const at = from + 60_000;
  const known = chat({ provider: provider(at) });
  const unknown = chat({ provider: { dispatchedAt: at } });
  assert.deepEqual((await report(thirds([unknown]))).cost, {
    attempts: 3, measuredAttempts: 0, pricedAttempts: 0, estimatedUsdMicros: null, tokens: null, conversations: null,
  });
  for (const activities of [
    { a: [known, unknown], b: [known], c: [known] },
    { a: [known, unknown], b: [unknown], c: [unknown] },
  ]) {
    assert.deepEqual((await report(activities)).cost, {
      attempts: 4, measuredAttempts: null, pricedAttempts: null, estimatedUsdMicros: null, tokens: null, conversations: null,
    });
  }
  const free = chat({ provider: provider(at, { nanos: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }) });
  assert.deepEqual((await report(thirds([free]))).cost, {
    attempts: 3, measuredAttempts: 3, pricedAttempts: 3, estimatedUsdMicros: 0,
    tokens: { input: 0, output: 0, cachedInput: 0, cacheWrite: 0 }, conversations: null,
  });
});

test('token totals keep missing cache data and small nonzero contributors private with independent price coverage', async () => {
  const at = from + 60_000;
  const tracked = chat({ provider: provider(at, { cacheWriteTokens: 10, cachedInputTokens: null }) });
  const standard = chat({ provider: provider(at, { cacheWriteTokens: 0 }) });
  const unpriced = chat({ provider: { ...provider(at), price: undefined } });
  const { cost } = await report({ a: [tracked, unpriced], b: [standard], c: [standard] });
  assert.deepEqual(cost, {
    attempts: 4, measuredAttempts: 4, pricedAttempts: null, estimatedUsdMicros: null,
    tokens: { input: 404, output: 80, cachedInput: null, cacheWrite: null }, conversations: null,
  });
  const most = provider(at, { inputTokens: Number.MAX_SAFE_INTEGER, nanos: Number.MAX_SAFE_INTEGER });
  const large = (await report(thirds([chat({ provider: most })]))).cost;
  assert.equal(large.tokens, null, 'an input sum outside the safe JSON integer range is unavailable');
  assert.equal(large.estimatedUsdMicros, Number((3n * BigInt(Number.MAX_SAFE_INTEGER) + 500n) / 1000n));
});

test('only closed and settled chat cohorts started in the window can contribute to the conversation average', async () => {
  const first = from + 60_000;
  const idle = generatedAt - 30 * 60_000;
  const turn = (conversationId, createdAt, overrides = {}) => chat({
    conversationId, conversationStarted: true, createdAt, providerSettledAt: createdAt + 100,
    provider: provider(createdAt + 1, { nanos: 1300 }), ...overrides,
  });
  const attempts = [
    turn('complete', first),
    turn('complete', idle, { conversationStarted: false, provider: provider(idle + 1, { nanos: 2200 }) }),
    turn('partial', first),
    turn('partial', first + 1000, { conversationStarted: false, provider: { dispatchedAt: first + 1001 } }),
    turn('still-active', idle + 1),
    turn('missing-settlement', first, { providerSettledAt: undefined }),
    turn('future-settlement', first, { providerSettledAt: generatedAt + 1 }),
    turn('earlier', from - 1),
    turn('earlier', first, { conversationStarted: false }),
    turn('no-dispatch', first, { provider: undefined }),
    turn('mixed', first, { provider: undefined }),
    turn('mixed', first + 1000, { conversationStarted: false, provider: provider(first + 1001, { nanos: 7501 }) }),
    turn('unsettled-without-dispatch', first),
    turn('unsettled-without-dispatch', first + 1000, { conversationStarted: false, provider: undefined, providerSettledAt: undefined }),
    turn('ignored-analysis', first, { kind: 'analysis' }),
    turn(undefined, first),
  ];
  const { cost } = await report(thirds(attempts));
  assert.deepEqual(cost.conversations, { closed: 9, priced: 6, averageUsdMicros: 6 });
  const onlyOneUnpriced = attempts.filter(row => row.conversationId !== 'partial');
  assert.deepEqual((await report({ a: attempts, b: onlyOneUnpriced, c: onlyOneUnpriced })).cost.conversations,
    { closed: 7, priced: null, averageUsdMicros: null });
});
