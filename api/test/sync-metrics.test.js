import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSyncMetrics } from '../sync-metrics.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 13, 18);
const accounts = ['private-metric-alfa', 'private-metric-beta', 'private-metric-gamma'];

function fixture(t, start = START) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'budboost-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-metrics.json');
  let now = start;
  const open = (onError = () => {}) => createSyncMetrics({ file, secret: 'test-sync-signing-material', now: () => now, onError });
  return { file, open, move: ms => { now += ms; } };
}

test('separate latency sources use nearest ranks and round to fixed upper bounds', t => {
  const clock = fixture(t);
  const metrics = clock.open();
  const serverMs = [5, 11, 121_000];
  const deviceMs = [11, 501, 1100];
  accounts.forEach((account, index) => {
    metrics.observe('upload', account, 'completed', serverMs[index]);
    assert.equal(metrics.receive(account, metrics.issue('upload', account), deviceMs[index]), true);
  });
  assert.equal(metrics.report().upload.server, null);
  clock.move(HOUR + 119_999);
  assert.equal(metrics.report().upload.server, null);
  clock.move(1);
  const displayed = metrics.report();
  assert.deepEqual(displayed.upload, {
    server: { samples: 3, p50UpperMs: 25, p95UpperMs: null },
    device: { samples: 3, p50UpperMs: 1000, p95UpperMs: 2000 },
    outcomes: { completed: 3, conflicts: 0, rejected: 0, unavailable: 0, interrupted: 0 },
  });
  assert.deepEqual(displayed.download, { server: null, device: null, outcomes: null });
  assert.doesNotMatch(JSON.stringify(displayed), /private-metric|receipt|"accounts"/);
  clock.move(30 * DAY);
  assert.equal(metrics.report().upload.server, null);
});

test('distinct accounts are required across hours and each nonempty outcome', t => {
  const clock = fixture(t);
  const metrics = clock.open();
  metrics.observe('download', accounts[0], 'completed', 10);
  clock.move(HOUR);
  metrics.observe('download', accounts[0], 'completed', 15);
  metrics.observe('download', accounts[1], 'completed', 20);
  clock.move(HOUR + 120_000);
  assert.equal(metrics.report().download.server, null);

  for (const account of accounts) metrics.observe('download', account, 'completed', 30);
  for (const account of accounts.slice(0, 2)) metrics.observe('download', account, 'unavailable');
  for (const account of accounts) metrics.observe('upload', account, 'conflicts');
  clock.move(HOUR);
  const snapshot = metrics.report();
  assert.equal(snapshot.download.server.samples, 6);
  assert.equal(snapshot.download.outcomes, null);
  assert.equal(snapshot.upload.server, null);
  assert.deepEqual(snapshot.upload.outcomes, { completed: 0, conflicts: 3, rejected: 0, unavailable: 0, interrupted: 0 });
});

test('invalid or cross-account device reports cannot consume a receipt', t => {
  const clock = fixture(t);
  const metrics = clock.open();
  const receipt = metrics.issue('upload', accounts[0]);
  assert.match(receipt, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(metrics.receive(accounts[0], receipt, -1), false);
  assert.equal(metrics.receive(accounts[0], receipt, 60_001), false);
  assert.equal(metrics.receive(accounts[1], receipt, 100), false);
  clock.move(119_999);
  assert.equal(metrics.receive(accounts[0], receipt, 0), true);
  assert.equal(metrics.receive(accounts[0], receipt, 100), false);
  const expired = metrics.issue('download', accounts[1]);
  clock.move(120_000);
  assert.equal(metrics.receive(accounts[1], expired, 100), false);
});

test('an unreadable metrics file cannot break sync or be silently overwritten', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = fixture(t);
  writeFileSync(clock.file, 'invalid JSON');
  let errors = 0;
  const metrics = clock.open(() => errors++);
  for (const account of accounts) metrics.observe('upload', account, 'completed', 17);
  assert.equal(metrics.receive(accounts[0], metrics.issue('upload', accounts[0]), 129), true);
  clock.move(HOUR + 120_000);
  t.mock.timers.tick(15_000);
  assert.equal(metrics.report().upload.server.samples, 3);
  assert.equal(metrics.storageFailed(), true);
  assert.equal(errors, 1);
  assert.equal(readFileSync(clock.file, 'utf8'), 'invalid JSON');
});
