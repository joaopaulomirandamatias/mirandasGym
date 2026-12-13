import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { confirmedRecoveries, recoveryCandidates } from '../recovery-metrics.js';
import { createSyncMetrics } from '../sync-metrics.js';

const withWorkouts = (...workouts) => ({ workouts });

test('normalizes one set of candidate IDs and drops only IDs absent from the upload', () => {
  const submitted = withWorkouts({ id: 2 }, { id: 'thursday' }, { id: 'ambiguous' }, { id: 'ambiguous' });
  assert.deepEqual([...recoveryCandidates({ backup: [2, 'ambiguous'], offline: ['thursday', 'missing'] }, submitted)], [
    ['2', 'backup'], ['thursday', 'offline'],
  ]);
  for (const malformed of [
    { offline: [2, '2'] }, { backup: [2], offline: ['2'] }, { backup: ['bad value'] },
    { offline: ['too-long-'.repeat(15)] }, { offline: [2], restore: ['thursday'] },
    { offline: [2.5] }, { offline: [Number.MAX_SAFE_INTEGER + 1] }, { offline: 2 },
    { backup: Array.from({ length: 4097 }, (_, index) => index) },
  ]) assert.equal(recoveryCandidates(malformed, submitted), null);
});

test('counts the effective document without stamps, representation changes, replays or deletes', () => {
  const original = withWorkouts(
    { id: 'changed', title: 'A', exercises: [{ id: 'lat', sets: [{ weight: 20, reps: 12 }] }] },
    { id: 2, title: 'B', sets: [{ weight: 10, reps: 12 }] },
    { id: 'removed' }, { id: 'ambiguous' }, { id: 'ambiguous' },
  );
  const submitted = withWorkouts(...original.workouts, { id: 'new', title: 'C' }, { id: 'not-saved' });
  const candidates = recoveryCandidates({
    offline: ['changed', 'removed', 'not-saved'], backup: ['new'], serverCopy: ['2', 'ambiguous', 'other'],
  }, submitted);
  const stored = withWorkouts(
    { id: 'changed', title: 'A', exercises: [{ id: 'lat', sets: [{ weight: 21, reps: 12 }] }] },
    { id: '2', _ts: 1, sets: [{ reps: 12, _f: { reps: 40 }, weight: 10, _u: 'kg' }], title: 'B' },
    { id: 'new', title: 'C' }, { id: 'other' }, { id: 'ambiguous' },
  );
  assert.deepEqual(confirmedRecoveries(original, stored, candidates), [
    { source: 'offline', added: 0, updated: 1 }, { source: 'backup', added: 1, updated: 0 },
  ]);
  assert.deepEqual(confirmedRecoveries(stored, stored, candidates), []);
});

test('operations count once per source and the report requires three accounts for each positive cell', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'budboost-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = Date.UTC(2026, 11, 13, 18);
  let at = start;
  const metrics = createSyncMetrics({ file: path.join(dir, 'metrics.json'), secret: 'private-test-key', now: () => at });
  metrics.recordRecoveries('first-private-uid', [
    { source: 'offline', added: 2, updated: 1 }, { source: 'backup', added: 0, updated: 0 },
  ]);
  metrics.recordRecoveries('second-private-uid', [{ source: 'offline', added: 1, updated: 0 }]);
  at += 3_600_000;
  metrics.recordRecoveries('third-private-uid', [{ source: 'offline', added: 1, updated: 0 }]);
  at += 3_720_000;
  assert.equal(metrics.recoveryReport().offline, null);
  for (const uid of ['second-private-uid', 'third-private-uid']) {
    metrics.recordRecoveries(uid, [{ source: 'offline', added: 0, updated: 1 }]);
  }
  at += 3_600_000;
  const report = metrics.recoveryReport();
  assert.deepEqual(report.offline, { operations: 5, added: 4, updated: 3 });
  assert.equal(report.backup, null);
  assert.equal(report.serverCopy, null);
  assert.doesNotMatch(JSON.stringify(report), /private-uid/);
  assert.deepEqual(metrics.report().upload, { server: null, device: null, outcomes: null });
  at += 30 * 86_400_000;
  assert.equal(metrics.recoveryReport().offline, null);
});
