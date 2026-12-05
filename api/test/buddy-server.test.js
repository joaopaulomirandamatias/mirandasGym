import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

test('Buddy uses API sessions, account isolation and origin checks with generation disabled', async t => {
  const origin = 'http://localhost:8080';
  const secret = randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-buddy-server-'));
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    users: [
      { id: 'owner', name: 'Admin', admin: true },
      { id: 'ana', name: 'Ana' },
      { id: 'caio', name: 'Caio' }
    ],
    creds: [], subs: [], invites: []
  }));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'localhost',
      ALLOW_GUEST: '1', ADMIN_UIDS: '', BUDDY_ENABLED: '0', OPENAI_API_KEY: ''
    }
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const base = `http://127.0.0.1:${await boundPort(child, () => log)}`;

  function token(uid) {
    const payload = `${uid}:${Date.now() + 60_000}:0`;
    return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  }

  async function request(endpoint, { method = 'GET', body, headers } = {}) {
    const res = await fetch(base + endpoint, {
      method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  }

  const ana = { Cookie: `gymsid=${token('ana')}` };
  const caio = { Authorization: `Bearer ${token('caio')}` };
  const admin = { Authorization: `Bearer ${token('owner')}` };
  assert.equal((await request('/api/buddy')).status, 401);
  assert.equal((await request('/api/buddy', { headers: ana })).body.enabled, false);

  const adminAccess = '/api/admin/buddy/access';
  const targetAccess = adminAccess + '?userId=ana';
  assert.equal((await request(targetAccess)).status, 401);
  assert.equal((await request(targetAccess, { headers: ana })).status, 403);
  const access = { method: 'POST', body: { userId: 'ana', plan: 'buddy', credits: 5 } };
  assert.equal((await request(adminAccess, { ...access, headers: ana })).status, 403);
  const provisioned = await request(adminAccess, { ...access, headers: admin });
  assert.equal(provisioned.status, 200);
  assert.deepEqual(provisioned.body, { plan: 'buddy', credits: 5, expiresAt: null, spentCredits: 0, accessVersion: 1 });
  assert.deepEqual((await request(targetAccess, { headers: admin })).body, provisioned.body);
  assert.equal((await request('/api/buddy', { headers: ana })).body.credits, 5);
  const other = await request('/api/buddy', { headers: caio });
  assert.equal(other.body.credits, 0);
  assert.deepEqual(other.body.history, []);

  const foreign = await request('/api/buddy/history', {
    method: 'DELETE', headers: { ...ana, Origin: 'https://other.example', 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.code, 'origin-mismatch');
  assert.equal((await request('/api/buddy/history', { method: 'DELETE', headers: ana })).status, 200);
  const chat = await request('/api/buddy/chat', { method: 'POST', headers: ana });
  assert.equal(chat.status, 503);
  assert.equal(chat.body.code, 'buddy-off');
});
