import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';

const API = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const ORIGIN = 'http://localhost:8080';
const ENDPOINT = '/api/buddy/progress/notifications';

async function startServer(t, enabled) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-progress-'));
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    users: ['owner', 'peer'].map(id => ({ id, name: id })), creds: [], invites: [],
    subs: [{ userId: 'owner', deviceId: 'chosen-browser', endpoint: 'https://push.example.test/owner',
      keys: { p256dh: 'fixture-key', auth: 'fixture-auth' } }],
  }));
  const child = spawn(process.execPath, ['server.js'], { cwd: API, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'localhost', BUDDY_PROGRESS_PUSH: enabled ? '1' : '0',
  } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => stderr);
  return (route, { uid, body } = {}) => {
    const headers = { Origin: ORIGIN };
    if (uid) {
      const payload = `${uid}:${Date.now() + 600_000}:0`;
      const signature = createHmac('sha256', secret).update(payload).digest('base64url');
      headers.Cookie = `gymsid=${payload}.${signature}`;
    }
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(`http://127.0.0.1:${port}${route}`, { headers,
      ...(body ? { method: 'PUT', body: JSON.stringify(body) } : {}),
    });
  };
}

test('only advertise the enabled push service to signed-in accounts and keep browser settings private', async t => {
  const request = await startServer(t, true);
  assert.equal((await (await request('/api/config')).json()).buddyProgressPush, undefined);
  assert.equal((await (await request('/api/config', { uid: 'owner' })).json()).buddyProgressPush, true);
  assert.equal((await request(ENDPOINT)).status, 401);
  const off = { cadence: 'off', deviceId: null, timeZone: null };
  assert.deepEqual(await (await request(ENDPOINT, { uid: 'owner' })).json(), off);

  const body = { cadence: 'both', deviceId: 'chosen-browser', timeZone: 'America/Sao_Paulo' };
  assert.equal((await request(ENDPOINT, { uid: 'peer', body })).status, 409);
  assert.deepEqual(await (await request(ENDPOINT, { uid: 'owner', body })).json(), body);
  assert.deepEqual(await (await request(ENDPOINT, { uid: 'peer' })).json(), off);
  assert.deepEqual(await (await request(ENDPOINT, { uid: 'owner', body: { cadence: 'off' } })).json(), off);
});

test('keep personal progress push off when the server has not enabled it', async t => {
  const request = await startServer(t, false);
  assert.equal((await (await request('/api/config', { uid: 'owner' })).json()).buddyProgressPush, undefined);
  assert.equal((await request(ENDPOINT, { uid: 'owner' })).status, 404);
});
