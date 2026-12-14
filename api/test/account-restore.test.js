import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { captureAccountRestore, reconcileAccountRestore } from '../account-restore.js';
import { createAccountDeletions } from '../account-deletions.js';

const cli = fileURLToPath(new URL('../account-restore.js', import.meta.url));
const secrets = ['a'.repeat(64), 'b'.repeat(64)];
const backup = { backupId: 'backup-fixture-12', backupAt: '2020-12-11T12:30:00.123Z' };
const now = () => Date.parse('2020-12-13T00:00:00Z');
const active = 'u_active_fixture';
const suspended = 'u_suspended_fixture';
const pending = 'u_pending_fixture';
const oldPrimary = 'u_deleted_primary_only';
const oldMirror = 'u_deleted_mirror_only';
const dbOf = ids => JSON.stringify({ users: ids.map(id => ({ id, name: 'Fictitious profile',
  email: 'fixture-profile@example.invalid', disabled: id === suspended })), creds: [], subs: [], invites: [] });

function volume(root, name, { primary, mirror = primary, journal, secret = secrets[0] }) {
  const dataDir = path.join(root, name);
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'secret'), secret + '\n');
  fs.writeFileSync(path.join(dataDir, 'db.json'), dbOf(primary));
  fs.writeFileSync(path.join(dataDir, 'db.json.bak'), dbOf(mirror));
  const journalPath = path.join(dataDir, 'account-deletions.json');
  if (journal) fs.writeFileSync(journalPath, JSON.stringify({ pending: journal }));
  return { dataDir, journalPath, primaryPath: path.join(dataDir, 'db.json'), mirrorPath: path.join(dataDir, 'db.json.bak') };
}

function fixture(t, { source, destination } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-restore-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'checkpoint.json');
  const sourceDb = volume(root, 'source', {
    primary: [active, suspended, pending], mirror: [active, suspended], journal: [pending], ...source,
  });
  const target = volume(root, 'restored', {
    primary: [active, suspended, oldPrimary, pending], mirror: [active, oldMirror, pending], journal: [pending], ...destination,
  });
  const captureInput = { ...backup, dataDir: sourceDb.dataDir, output, volumeName: 'Fonte em manutenção' };
  const restoreInput = { ...backup, dataDir: target.dataDir, checkpoint: output, volumeName: 'Volume restaurado às 13:30' };
  return { root, target, sourceDb, output, captureInput, restoreInput,
    capture: () => captureAccountRestore(captureInput, { env: {}, now }),
    inspect: () => reconcileAccountRestore(restoreInput, { env: {} }),
    prepare: () => reconcileAccountRestore(restoreInput, { env: {}, prepare: true }) };
}

test('captures qualified source accounts without raw IDs, including a suspended account', t => {
  const f = fixture(t);
  assert.deepEqual(f.capture(), { ready: true, activeAccounts: 2 });
  const bytes = fs.readFileSync(f.output, 'utf8');
  const checkpoint = JSON.parse(bytes);
  assert.equal(checkpoint.version, 1);
  assert.equal(checkpoint.sourceVolume, f.captureInput.volumeName);
  assert.equal(checkpoint.active.length, 2);
  assert.ok(checkpoint.active.every(value => /^[a-f0-9]{64}$/.test(value)));
  assert.ok(checkpoint.active.every(value => value !== checkpoint.signature));
  for (const raw of [active, suspended, pending, 'Fictitious profile', 'fixture-profile@example.invalid', secrets[0]]) {
    assert.equal(bytes.includes(raw), false);
  }
  assert.equal(fs.statSync(f.output).mode & 0o777, 0o600);
  assert.throws(() => f.capture(), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(f.output, 'utf8'), bytes);
});

test('inspects both copies read-only and atomically enqueues primary-only and mirror-only deletions', t => {
  const f = fixture(t);
  f.capture();
  const beforeJournal = fs.readFileSync(f.target.journalPath, 'utf8');
  const primary = fs.readFileSync(f.target.primaryPath, 'utf8');
  const mirror = fs.readFileSync(f.target.mirrorPath, 'utf8');
  const plan = { ready: true, activeAccounts: 2, restoredAccounts: 5, missingAccounts: 0,
    pendingDeletions: 1, additionalDeletions: 2 };
  assert.deepEqual(f.inspect(), plan);
  assert.equal(fs.readFileSync(f.target.journalPath, 'utf8'), beforeJournal);
  assert.deepEqual(f.prepare(), plan);
  const queued = fs.readFileSync(f.target.journalPath, 'utf8');
  assert.deepEqual(JSON.parse(queued), { pending: [pending, oldPrimary, oldMirror] });
  assert.equal(fs.readFileSync(f.target.primaryPath, 'utf8'), primary);
  assert.equal(fs.readFileSync(f.target.mirrorPath, 'utf8'), mirror);
  assert.deepEqual(f.prepare(), { ...plan, pendingDeletions: 3, additionalDeletions: 0 });
  assert.equal(fs.readFileSync(f.target.journalPath, 'utf8'), queued);
});

test('refuses prepare when the primary would lose a current account, even if its copy can see it', t => {
  const f = fixture(t, { destination: { primary: [active, oldPrimary], mirror: [active, suspended, oldMirror], journal: undefined } });
  f.capture();
  const report = f.inspect();
  assert.equal(report.ready, false);
  assert.equal(report.missingAccounts, 1);
  assert.deepEqual(f.prepare(), report);
  assert.equal(fs.existsSync(f.target.journalPath), false);
});

test('leaves a legacy empty journal absent when no exclusions are needed', t => {
  const f = fixture(t, {
    source: { primary: [active], mirror: [active], journal: undefined },
    destination: { primary: [active], mirror: [active], journal: undefined },
  });
  f.capture();
  assert.equal(f.prepare().ready, true);
  assert.equal(fs.existsSync(f.target.journalPath), false);
});

test('refuses differing source accounts, corrupt databases and a backup at or after capture', t => {
  const f = fixture(t, { source: { mirror: [active], primary: [active, suspended] } });
  assert.throws(() => f.capture(), /source account databases disagree/);
  assert.equal(fs.existsSync(f.output), false);
  fs.writeFileSync(f.sourceDb.mirrorPath, '{');
  assert.throws(() => f.capture(), /Invalid JSON/);
  assert.throws(() => captureAccountRestore({ ...f.captureInput, backupAt: new Date(now()).toISOString() }, { env: {}, now }), /predate/);
  assert.equal(fs.existsSync(f.output), false);
});

test('refuses a malformed destination database without changing its deletion journal', t => {
  const f = fixture(t);
  f.capture();
  fs.writeFileSync(f.target.mirrorPath, dbOf([suspended, suspended]));
  assert.throws(() => f.prepare(), /duplicate IDs/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.target.journalPath, 'utf8')), { pending: [pending] });
});

test('adds a batch as one commit and retains the previous batch on an invalid ID or failed rename', t => {
  const f = fixture(t);
  const journal = createAccountDeletions(f.target.journalPath);
  assert.throws(() => journal.addMany([oldPrimary, '../invalid']), /Invalid account deletion ID/);
  assert.throws(() => journal.addMany(new Array(1)), /Invalid account deletion ID/);
  const rename = fs.renameSync;
  let writes = 0;
  try {
    fs.renameSync = (from, to) => {
      if (to === f.target.journalPath && ++writes === 1) throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
      return rename(from, to);
    };
    assert.throws(() => journal.addMany([oldPrimary, oldMirror]), { code: 'EIO' });
    assert.deepEqual(journal.list(), [pending]);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.target.journalPath, 'utf8')), { pending: [pending] });
    journal.addMany([oldPrimary, oldMirror]);
    journal.addMany([oldPrimary, oldMirror]);
    assert.equal(writes, 2);
  } finally { fs.renameSync = rename; }
  assert.deepEqual(journal.list(), [pending, oldPrimary, oldMirror]);
});

test('rejects checkpoint tampering, a different secret and the wrong source, backup or Railway environment', t => {
  const f = fixture(t);
  f.capture();
  const reconcile = (changes, env = {}) => reconcileAccountRestore({ ...f.restoreInput, ...changes }, { env, prepare: true });
  assert.throws(() => reconcile({ volumeName: f.captureInput.volumeName }), /different destination/);
  assert.throws(() => reconcile({ backupId: 'other-backup' }), /requires this backup/);
  assert.throws(() => reconcile({ backupAt: '2020-12-11T12:30:00.124Z' }), /requires this backup/);
  assert.throws(() => reconcile({}, { RAILWAY_VOLUME_NAME: 'outro volume' }), /match the Railway environment/);
  assert.throws(() => reconcile({}, { RAILWAY_VOLUME_MOUNT_PATH: f.sourceDb.dataDir }), /does not match/);
  const restoredSecret = path.join(f.target.dataDir, 'secret');
  fs.writeFileSync(restoredSecret, secrets[1]);
  assert.throws(() => f.prepare(), /does not authenticate/);
  fs.writeFileSync(restoredSecret, secrets[0]);
  const forged = JSON.parse(fs.readFileSync(f.output, 'utf8'));
  forged.active = [];
  fs.writeFileSync(f.output, JSON.stringify(forged));
  assert.throws(() => f.prepare(), /does not authenticate/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.target.journalPath, 'utf8')), { pending: [pending] });
});

test('guards against checkpoint paths disguised by links and a linkable journal temporary path', t => {
  const f = fixture(t);
  const alias = path.join(f.root, 'alias-to-source');
  fs.symlinkSync(f.sourceDb.dataDir, alias);
  assert.throws(() => captureAccountRestore({ ...f.captureInput, output: path.join(alias, 'hidden.json') }, { env: {}, now }), /outside/);
  assert.equal(fs.existsSync(path.join(f.sourceDb.dataDir, 'hidden.json')), false);
  f.capture();
  const insideCheckpoint = path.join(f.target.dataDir, 'copied-checkpoint.json');
  const aliasToIt = path.join(f.root, 'alias-to-target-checkpoint.json');
  fs.copyFileSync(f.output, insideCheckpoint);
  fs.symlinkSync(insideCheckpoint, aliasToIt);
  assert.throws(() => reconcileAccountRestore({ ...f.restoreInput, checkpoint: aliasToIt }, { env: {}, prepare: true }), /outside/);
  const primary = fs.readFileSync(f.target.primaryPath, 'utf8');
  fs.linkSync(f.target.primaryPath, f.target.journalPath + '.tmp');
  assert.throws(() => f.prepare(), /regular file with one link/);
  assert.equal(fs.readFileSync(f.target.primaryPath, 'utf8'), primary);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.target.journalPath, 'utf8')), { pending: [pending] });
});

test('reports counts on the CLI and exits unsuccessfully on a missing current account', t => {
  const f = fixture(t, { destination: { primary: [active], mirror: [active, suspended], journal: undefined } });
  f.capture();
  const env = { PATH: process.env.PATH, RAILWAY_VOLUME_NAME: f.restoreInput.volumeName, RAILWAY_VOLUME_MOUNT_PATH: f.target.dataDir };
  const result = spawnSync(process.execPath, [cli, 'inspect', '--data-dir', f.target.dataDir, '--checkpoint', f.output,
    '--backup-id', backup.backupId, '--backup-at', backup.backupAt], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { ...f.inspect(), ready: false });
  assert.equal(result.stderr, '');
  assert.equal(fs.existsSync(f.target.journalPath), false);
});
