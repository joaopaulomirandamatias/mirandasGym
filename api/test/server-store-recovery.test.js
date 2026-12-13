import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApplePurchaseJournal } from '../billing/store-apple-journal.js';
import { boundPort } from './helpers.mjs';

test('paired iOS clients discover paused recovery only for their own recorded purchase', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-recovery-config-'));
  const secret = randomBytes(32).toString('hex');
  const bundleId = 'com.budboost.fixture';
  const origin = 'https://budboost.example';
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    users: [{ id: 'owner', name: 'Owner' }, { id: 'other', name: 'Other' }], creds: [], subs: [], invites: [],
  }));

  const journal = createApplePurchaseJournal({ file: path.join(dir, 'billing', 'apple-store', `${bundleId}.enc`), secret, bundleId });
  const appAccountToken = journal.accountToken('owner');
  journal.accountToken('other');
  const productId = 'buddy.credits.retired';
  journal.save({ id: journal.purchaseKey('2100000000000001'), userId: 'owner', productId, credits: 24, pending: false });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: origin, RP_ID: 'budboost.example',
      APPLE_STORE_PILOT: '0', APPLE_STORE_BUNDLE_ID: bundleId, APPLE_STORE_ACCOUNTS: '', APPLE_STORE_PRODUCTS: '[]',
      APPLE_STORE_ISSUER_ID: '', APPLE_STORE_KEY_ID: '', APPLE_STORE_PRIVATE_KEY: '', GOOGLE_PLAY_STORE_PILOT: '0',
    },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  const base = `http://127.0.0.1:${await boundPort(child, () => logs)}`;

  function session(uid, kind) {
    const value = `${uid}:${Date.now() + 60_000}:0:${kind}`;
    return value + '.' + createHmac('sha256', secret).update(value).digest('base64url');
  }
  const paired = uid => ({ Authorization: `Bearer ${session(uid, 'b')}` });
  const get = (route, headers) => fetch(base + route, { headers: { Origin: origin, ...headers } });
  const catalog = '/api/billing/store/apple/products';
  const config = await get('/api/config', paired('owner'));
  assert.equal((await config.json()).billing?.appleStorePilot, true);
  const recovery = await get(catalog, paired('owner'));
  assert.equal(recovery.status, 200);
  assert.deepEqual(await recovery.json(), { mode: 'sandbox', appAccountToken, products: [], recoveryProductIds: [productId] });

  for (const headers of [{}, paired('other'), { Cookie: `__Host-gymsid=${session('owner', 'c')}` }]) {
    const hidden = await get('/api/config', headers);
    assert.equal((await hidden.json()).billing?.appleStorePilot, undefined);
    const denied = await get(catalog, headers);
    assert.equal(denied.status, 404);
    await denied.json();
  }
});
