import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuddyPricing } from '../coach/buddy/pricing.js';

const at = Date.parse('2026-12-13T00:00:00Z');
const record = {
  version: 'fixture-1', validFrom: at, model: 'fixture-chat-2026', serviceTier: 'default',
  inputUsdMicrosPerMillion: 2_000_000, cachedInputUsdMicrosPerMillion: 1_000_000,
  cacheWriteUsdMicrosPerMillion: 3_000_000, outputUsdMicrosPerMillion: 5_000_000
};
const usage = {
  model: record.model, serviceTier: record.serviceTier,
  inputTokens: 1000, cachedInputTokens: 100, cacheWriteTokens: 50, outputTokens: 250
};
const pricing = (...rows) => createBuddyPricing(JSON.stringify(rows));

test('quotes the exact returned model and service tier with the tariff in force at dispatch', () => {
  const rates = pricing({ ...record, version: 'fixture-2', validFrom: at + 60_000, outputUsdMicrosPerMillion: 6_000_000 },
    record, { ...record, version: 'fixture-priority', serviceTier: 'priority', outputUsdMicrosPerMillion: 10_000_000 });
  assert.equal(rates.configured, true);
  assert.equal(rates.quote(usage, at - 1), null);
  assert.deepEqual(rates.quote(usage, at), { version: 'fixture-1', costNanoUsd: 3_200_000 });
  assert.deepEqual(rates.quote(usage, at + 60_000), { version: 'fixture-2', costNanoUsd: 3_450_000 });
  assert.deepEqual(rates.quote({ ...usage, serviceTier: 'priority' }, at), { version: 'fixture-priority', costNanoUsd: 4_450_000 });
  for (const change of [{ model: 'fixture-chat' }, { serviceTier: 'flex' }, { serviceTier: null }]) {
    assert.equal(rates.quote({ ...usage, ...change }, at), null);
  }
});

test('unobserved cache counters cannot be priced when they could change the estimate', () => {
  const rates = pricing(record);
  assert.equal(rates.quote({ ...usage, cachedInputTokens: null }, at), null);
  assert.equal(rates.quote({ ...usage, cacheWriteTokens: null }, at), null);
  assert.equal(rates.quote({ ...usage, cachedInputTokens: 999, cacheWriteTokens: 50 }, at), null);
  const flatInput = pricing({ ...record, cachedInputUsdMicrosPerMillion: record.inputUsdMicrosPerMillion,
    cacheWriteUsdMicrosPerMillion: record.inputUsdMicrosPerMillion });
  assert.deepEqual(flatInput.quote({ ...usage, cachedInputTokens: null, cacheWriteTokens: null }, at),
    { version: 'fixture-1', costNanoUsd: 3_250_000 });
  assert.deepEqual(rates.quote({ ...usage, inputTokens: 0, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 0 }, at),
    { version: 'fixture-1', costNanoUsd: 0 });
});

test('a historical tariff fills only an unpriced observation and preserves an existing recorded quote', () => {
  const rate = pricing(record);
  const prior = { version: 'fixture-old', costNanoUsd: 123 };
  const rows = [
    { provider: { dispatchedAt: at, usage } },
    { provider: { dispatchedAt: at, usage, price: prior } },
    { provider: { dispatchedAt: at } },
    { provider: { dispatchedAt: at - 1, usage } },
    {}
  ];
  const result = rate.priceActivity(rows);
  assert.deepEqual(result[0].provider.price, { version: 'fixture-1', costNanoUsd: 3_200_000 });
  assert.equal(rows[0].provider.price, undefined);
  assert.equal(result[1].provider.price, prior);
  assert.deepEqual(result.slice(2), rows.slice(2));
  const unconfigured = createBuddyPricing('');
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.quote(usage, at), null);
  assert.deepEqual(unconfigured.priceActivity(rows), rows);
});

test('ambiguous or invalid tariffs cannot silently take effect', () => {
  assert.throws(() => createBuddyPricing('{malformed'), /Invalid Buddy cost tariff/);
  assert.throws(() => pricing(record, { ...record, version: 'another-version' }), /Invalid Buddy cost tariff/);
  assert.throws(() => pricing(record, { ...record, validFrom: at + 1 }), /Invalid Buddy cost tariff/);
  assert.throws(() => pricing({ ...record, serviceTier: 'auto' }), /Invalid Buddy cost tariff/);
  assert.throws(() => pricing({ ...record, outputUsdMicrosPerMillion: 0.5 }), /Invalid Buddy cost tariff/);
  assert.throws(() => pricing({ ...record, inputUsdMicrosPerMillion: -1 }), /Invalid Buddy cost tariff/);
});
