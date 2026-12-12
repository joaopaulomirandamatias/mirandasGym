import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';

const API = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const ORIGIN = 'https://budboost.example.test';
const ENDPOINT = '/api/buddy/progress/email';
const PASSWORD = 'Fixture-Training-6849';
const intercept = `const realFetch = globalThis.fetch;
globalThis.fetch = async function(url, options) {
  if (String(url) !== 'https://api.resend.com/emails') return realFetch(url, options);
  process.send(JSON.parse(options.body));
  return Response.json({ id: 'edd6d09c-e289-4059-b353-db02f9120129' });
};`;

async function startServer(t, configured) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-email-'));
  const child = spawn(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(intercept), 'server.js'],
    { cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {
      ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.example.test',
      PASSWORD_LOGIN: '1', ALLOW_GUEST: '0', INVITE_ONLY: '', BUDDY_PROGRESS_EMAIL: '1',
      BUDDY_PROGRESS_EMAIL_FROM: configured ? 'BudBoost <buddy@example.test>' : '',
      RESEND_API_KEY: configured ? 'fixture-transport-credential' : '',
    } },
  );
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => stderr);
  let cookie;
  function request(route, { body, method = body ? 'POST' : 'GET', session = true } = {}) {
    return fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
      Origin: ORIGIN,
      ...(session && cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  const registration = await request('/api/register/password', {
    body: { name: 'Buddy Email Fixture', password: PASSWORD, email: 'aluno@example.test' }, session: false,
  });
  assert.equal(registration.status, 200, `Registration failed: ${await registration.text()}`);
  cookie = registration.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return { request, message: () => once(child, 'message').then(([mail]) => mail) };
}

test('hooks up authenticated confirmation, explicit opt-in, and revocation when the login address changes', async t => {
  const { request, message } = await startServer(t, true);
  assert.equal((await (await request('/api/config', { session: false })).json()).buddyProgressEmail, undefined);
  assert.equal((await (await request('/api/config')).json()).buddyProgressEmail, true);
  assert.equal((await request(ENDPOINT, { session: false })).status, 401);
  const initial = await (await request(ENDPOINT)).json();
  assert.equal(initial.cadence, 'off');
  assert.equal(initial.verified, false);
  assert.notEqual(initial.emailMasked, 'aluno@example.test');

  const preference = { cadence: 'weekly', timeZone: 'America/Sao_Paulo' };
  assert.equal((await request(ENDPOINT, { method: 'PUT', body: preference })).status, 409);
  const pendingMail = message();
  const requested = await request(ENDPOINT + '/verify/request', { body: {} });
  assert.equal(requested.status, 202);
  const mail = await pendingMail;
  assert.deepEqual(mail.to, ['aluno@example.test']);
  const code = /[A-Za-z0-9_-]{22}/.exec(mail.text)?.[0];
  assert.ok(code);
  const confirmed = await (await request(ENDPOINT + '/verify/confirm', { body: { code } })).json();
  assert.equal(confirmed.verified, true);
  assert.equal(confirmed.cadence, 'off');
  const optedIn = await (await request(ENDPOINT, { method: 'PUT', body: preference })).json();
  assert.equal(optedIn.cadence, 'weekly');

  for (const email of ['novo@example.test', 'aluno@example.test']) {
    assert.equal((await request('/api/account/email', { body: { email, current: PASSWORD } })).status, 200);
    const changed = await (await request(ENDPOINT)).json();
    assert.equal(changed.verified, false);
    assert.equal(changed.cadence, 'off');
  }
  assert.equal((await request(ENDPOINT + '/verify/confirm', { body: { code } })).status, 400);
});

test('hide the email channel when the sender configuration is incomplete', async t => {
  const { request } = await startServer(t, false);
  assert.equal((await (await request('/api/config')).json()).buddyProgressEmail, undefined);
  assert.equal((await request(ENDPOINT)).status, 404);
});
