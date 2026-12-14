import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../password.js';
import { boundPort } from './helpers.mjs';

const API = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'http://localhost:8080';
const DELETED = 'u_fixture_deleted';
const SURVIVOR = 'u_fixture_survivor';
const password = 'test-only recovery proof';

function startApi(dir, mountedName, approvedName) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', ORIGIN, RP_ID: 'localhost', DATA_DIR: dir,
      PASSWORD_LOGIN: '1', REQUIRE_RAILWAY_VOLUME: '0', RAILWAY_VOLUME_NAME: mountedName,
      BUDBOOST_EXPECTED_RAILWAY_VOLUME: approvedName },
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const closed = once(child, 'close');
  return {
    closed,
    log: () => log,
    base: async () => `http://127.0.0.1:${await boundPort(child, () => log)}`,
    async stop() { child.kill(); await closed; },
  };
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });

test('a complete volume restore stays closed until the approved copy can replay account deletions', { timeout: 30_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-volume-restore-'));
  const current = path.join(root, 'current');
  const restored = path.join(root, 'restored');
  const checkpoint = path.join(root, 'checkpoint.json');
  const originalName = 'fixture-volume';
  const restoredName = 'fixture-from-backup';
  let server;
  t.after(async () => { await server?.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(current);
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(current, 'secret'), secret, { mode: 0o600 });
  const now = new Date().toISOString();
  const db = { users: [
    { id: SURVIVOR, name: 'Perfil Mantido', created: now, admin: true },
    { id: DELETED, name: 'Perfil Excluído', created: now, pw: { h: await hashPassword(password), set: now } },
  ], creds: [], subs: [], invites: [] };
  const survivorState = { unit: 'kg', workouts: [], _rev: 17 };
  write(path.join(current, 'db.json'), db);
  write(path.join(current, 'db.json.bak'), db);
  write(path.join(current, `state-${SURVIVOR}.json`), survivorState);
  write(path.join(current, `state-${DELETED}.json`), { unit: 'kg', workouts: [], _rev: 4 });
  fs.cpSync(current, restored, { recursive: true });
  const backup = ['--backup-id', 'fixture-snapshot', '--backup-at', now];
  const withSession = id => {
    const data = `${id}:${Date.now() + 60_000}:0`;
    const mac = createHmac('sha256', secret).update(data).digest('base64url');
    return { Cookie: `gymsid=${data}.${mac}` };
  };
  const cli = (action, ...args) => JSON.parse(execFileSync(process.execPath, [
    'account-restore.js', action, ...backup, ...args,
  ], { cwd: API, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, RAILWAY_VOLUME_NAME: '', RAILWAY_VOLUME_MOUNT_PATH: '' },
  }));

  server = startApi(current, originalName, originalName);
  const base = await server.base();
  const deleted = await fetch(`${base}/api/account/delete`, {
    method: 'POST',
    headers: { ...withSession(DELETED), Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Perfil Excluído', current: password }),
  });
  assert.equal(deleted.status, 200, await deleted.text());
  await server.stop();
  cli('capture', '--data-dir', current, '--volume-name', originalName, '--output', checkpoint);

  // The complete copy includes the profile and training history from before the deletion.
  // A Railway restore replaces the mount but preserves the service's approved name.
  server = startApi(restored, restoredName, originalName);
  assert.equal((await server.closed)[0], 1, server.log());
  assert.ok(!fs.existsSync(path.join(restored, 'account-deletions.json')));
  assert.ok(fs.existsSync(path.join(restored, `state-${DELETED}.json`)));
  const input = ['--data-dir', restored, '--volume-name', restoredName, '--checkpoint', checkpoint];
  assert.equal(cli('inspect', ...input).ready, true);
  assert.ok(!fs.existsSync(path.join(restored, 'account-deletions.json')));
  assert.equal(cli('prepare', ...input).ready, true);
  assert.deepEqual(read(path.join(restored, 'account-deletions.json')).pending, [DELETED]);

  server = startApi(restored, restoredName, restoredName);
  const reopened = await server.base();
  assert.equal((await fetch(`${reopened}/api/me`, { headers: withSession(DELETED) })).status, 401);
  assert.equal((await fetch(`${reopened}/api/me`, { headers: withSession(SURVIVOR) })).status, 200);
  for (const file of ['db.json', 'db.json.bak']) {
    assert.deepEqual(read(path.join(restored, file)).users.map(user => user.id), [SURVIVOR]);
  }
  assert.ok(!fs.existsSync(path.join(restored, `state-${DELETED}.json`)));
  assert.deepEqual(read(path.join(restored, `state-${SURVIVOR}.json`)), survivorState);
});
