import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { boundPort, eventually } from './helpers.mjs';

const ORIGIN = 'https://budboost.test';
const APP_ORIGIN = 'capacitor://localhost';
const INITIAL = Date.parse('2026-12-13T13:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TTL = 120_000;
const DATA = '/api/data';
const SAMPLE = DATA + '/sync-metrics';
const METRICS = '/api/admin/training-metrics';
const TIMING = 'X-BudBoost-Sync-Timing';
const RECEIPT = 'X-BudBoost-Sync-Receipt';
const USERS = ['sync-ana', 'sync-bia', 'sync-caio'];
const OWNER = 'sync-owner';
const ADMIN = 'sync-admin';

async function server(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-sync-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const users = [...USERS, 'sync-empty', 'sync-broken'].map(id => ({ id, name: `Private ${id}` }));
  users.push({ id: OWNER, name: 'Private Owner', admin: true, owner: true }, { id: ADMIN, name: 'Private Admin', admin: true });
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  const stateFile = uid => path.join(dir, `state-${uid}.json`);
  const clock = path.join(dir, 'clock');
  const preload = path.join(dir, 'fixture.mjs');
  const failFlag = path.join(dir, 'fail-next-sync-write');
  const flushFlag = path.join(dir, 'flush-sync-fixture');
  const observed = path.join(dir, 'observed-exchanges');
  fs.writeFileSync(observed, '');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { ServerResponse } from 'node:http';
    Date.now = () => Number(fs.readFileSync(process.env.SYNC_FIXTURE_CLOCK, 'utf8'));
    const emit = ServerResponse.prototype.emit;
    ServerResponse.prototype.emit = function (event, ...args) {
      const result = emit.call(this, event, ...args);
      const observed = event === 'finish' || (event === 'close' && !this.writableFinished);
      if (observed && this.req?.url === '/api/data' && this.statusCode !== 401) {
        fs.appendFileSync(process.env.SYNC_FIXTURE_OBSERVED, '.');
      }
      return result;
    };
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      const flag = process.env.SYNC_FIXTURE_FAIL_FLAG;
      if (fs.existsSync(flag) && fs.readFileSync(flag, 'utf8') === destination) {
        fs.unlinkSync(flag);
        throw Object.assign(new Error('simulated profile write failure'), { code: 'EIO' });
      }
      return rename(source, destination);
    };
    const regularTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay !== 15000 || !new Error().stack.includes('/sync-metrics.js:')) {
        return regularTimeout(callback, delay, ...args);
      }
      // Keep the real flush callback pending until the HTTP fixture requests a checkpoint.
      const timer = setInterval(() => {
        const flag = process.env.SYNC_FIXTURE_FLUSH_FLAG;
        if (!fs.existsSync(flag)) return;
        clearInterval(timer);
        callback(...args);
        fs.unlinkSync(flag);
      }, 10);
      return timer;
    };
  `);
  const at = time => {
    fs.writeFileSync(clock + '.next', String(time));
    fs.renameSync(clock + '.next', clock);
  };
  at(INITIAL);
  let exchanges = 0;
  async function awaitObservation() {
    const expected = ++exchanges;
    await eventually(() => fs.statSync(observed).size >= expected);
  }

  let child, port, log;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    child = spawn(process.execPath, ['--import', preload, 'server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATA_DIR: dir, ORIGIN, RP_ID: 'budboost.test', PORT: '0', ADMIN_UIDS: '',
        FIRST_USER_ADMIN: '0', ALLOW_GUEST: '0', BUDDY_ENABLED: '0', BUDDY_PROGRESS_EMAIL: '0',
        BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0', SYNC_FIXTURE_CLOCK: clock,
        SYNC_FIXTURE_FAIL_FLAG: failFlag, SYNC_FIXTURE_FLUSH_FLAG: flushFlag, SYNC_FIXTURE_OBSERVED: observed },
    });
    log = '';
    child.stdout.on('data', chunk => log += chunk);
    child.stderr.on('data', chunk => log += chunk);
    port = await boundPort(child, () => log);
  }
  await start();
  function session(uid, kind) {
    const claim = `${uid}:${INITIAL + 62 * DAY}:0:${kind}`;
    return `${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
  }
  async function request(method, route, { uid, body, opted = false, gzip = false, status = 200, native = false } = {}) {
    const headers = { Origin: native ? APP_ORIGIN : ORIGIN, 'Content-Type': 'application/json' };
    if (uid && native) headers.Authorization = `Bearer ${session(uid, 'b')}`;
    else if (uid) headers.Cookie = `__Host-gymsid=${session(uid, 'c')}`;
    if (opted) headers[TIMING] = '1';
    if (gzip) headers['Content-Encoding'] = 'gzip';
    const sent = JSON.stringify(body);
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers, body: gzip ? gzipSync(sent) : sent,
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${method} ${route} ${JSON.stringify(payload)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    // The client may read the body before the server's finish listener records its time bucket.
    if (route === DATA && status !== 401) await awaitObservation();
    return { payload, receipt: response.headers.get(RECEIPT), headers: response.headers };
  }

  return {
    at, request, stateFile,
    read: (uid, opts = {}) => request('GET', DATA, { uid, ...opts }),
    write: (uid, baseRev, opts = {}) => request('PUT', DATA, { uid, body: { state: { routines: [], workouts: [] }, baseRev }, ...opts }),
    sample: async (uid, receipt, ms, status = 200) => (await request('POST', SAMPLE, { uid, body: { receipt, ms }, status })).payload,
    report: async () => (await request('GET', METRICS, { uid: OWNER })).payload.sync,
    preflight: () => fetch(`http://127.0.0.1:${port}${DATA}`, {
      method: 'OPTIONS', headers: { Origin: APP_ORIGIN, 'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': `authorization,content-encoding,${TIMING}` },
    }),
    failWrite(uid) { fs.writeFileSync(failFlag, stateFile(uid)); },
    async interruptWrite(uid) {
      const previous = log.match(/client went away mid-body/g)?.length ?? 0;
      const client = httpRequest({ hostname: '127.0.0.1', port, path: DATA, method: 'PUT', headers: {
        Cookie: `__Host-gymsid=${session(uid, 'c')}`, Expect: '100-continue',
        'Content-Type': 'application/json', 'Content-Length': '5000',
      } });
      client.on('error', () => {});
      const ready = once(client, 'continue', { signal: AbortSignal.timeout(5000) });
      client.flushHeaders();
      try {
        await ready;
        await new Promise(resolve => client.write('{"state":', resolve));
      } finally { client.destroy(); }
      await eventually(() => (log.match(/client went away mid-body/g)?.length ?? 0) > previous);
      await awaitObservation();
    },
    async restart() { await stop(); await start(); },
    async flush() {
      fs.writeFileSync(flushFlag, 'flush');
      await eventually(() => !fs.existsSync(flushFlag));
      return fs.readFileSync(path.join(dir, 'sync-metrics.json'), 'utf8');
    },
  };
}

function validReceipt(response) {
  assert.match(response.receipt, /^[A-Za-z0-9_-]{24}$/);
  return response.receipt;
}

test('real sync responses issue scoped one-use timing receipts without altering gzip, revision or error semantics', async t => {
  const h = await server(t);
  const [ana, bia] = USERS;
  assert.equal((await h.read(undefined, { opted: true, status: 401 })).receipt, null);
  assert.equal((await h.write(undefined, 0, { opted: true, status: 401 })).receipt, null);
  await h.sample(undefined, randomBytes(18).toString('base64url'), 10, 401);
  await h.request('GET', METRICS, { status: 401 });
  await h.request('GET', METRICS, { uid: ADMIN, status: 403 });
  const empty = await h.read('sync-empty', { opted: true });
  assert.deepEqual(empty.payload, { rev: 0, state: null });
  assert.equal(empty.receipt, null);

  const tracked = { opted: true };
  const preflight = await h.preflight();
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /x-budboost-sync-timing/i);
  assert.equal((await h.write(ana, 0)).receipt, null, 'opt-in is required for the receipt');
  assert.equal((await h.read(ana)).receipt, null);
  const gzipWrite = await h.write(ana, 1, { ...tracked, gzip: true, native: true });
  assert.equal(gzipWrite.payload.ok, true);
  assert.equal(gzipWrite.payload.rev, 2);
  assert.match(gzipWrite.headers.get('access-control-expose-headers') || '', /x-budboost-sync-receipt/i);
  const uploadReceipt = validReceipt(gzipWrite);
  assert.deepEqual(await h.sample(bia, uploadReceipt, 75), { ok: false });
  for (const ms of [-1, 60001, 0.5, '100', null, undefined]) await h.sample(ana, uploadReceipt, ms, 400);
  await h.sample(ana, undefined, 50, 400);
  await h.request('POST', SAMPLE, { uid: ana, body: { receipt: uploadReceipt, ms: 50, userId: bia }, status: 400 });
  const results = await Promise.all([h.sample(ana, uploadReceipt, 75),
    h.request('POST', SAMPLE, { uid: ana, native: true, body: { receipt: uploadReceipt, ms: 75 } }).then(res => res.payload)]);
  assert.deepEqual(results.map(result => result.ok).sort(), [false, true]);
  assert.deepEqual(await h.sample(ana, randomBytes(18).toString('base64url'), 10), { ok: false });

  const revision = await h.request('GET', DATA + '/rev', { uid: ana, ...tracked });
  assert.equal(revision.payload.rev, 2);
  assert.equal(revision.receipt, null);
  const conflict = await h.write(ana, 1, { ...tracked, gzip: true, status: 409 });
  assert.equal(conflict.payload.rev, 2);
  assert.equal(conflict.payload.state._rev, 2);
  assert.equal(conflict.receipt, null);
  h.failWrite(ana);
  assert.equal((await h.write(ana, 2, { ...tracked, status: 500 })).receipt, null);
  fs.writeFileSync(h.stateFile('sync-broken'), 'broken profile fixture');
  assert.equal((await h.read('sync-broken', { ...tracked, status: 503 })).receipt, null);
  assert.equal((await h.write('sync-broken', 0, { ...tracked, status: 503 })).receipt, null);
  assert.equal(fs.readFileSync(h.stateFile('sync-broken'), 'utf8'), 'broken profile fixture');

  const before = await h.read(ana, tracked);
  assert.equal(before.payload.rev, 2, 'failed uploads cannot advance the saved revision');
  const validAtDeadline = validReceipt(before);
  const expires = validReceipt(await h.read(ana, tracked));
  assert.deepEqual(await h.sample(ana, validReceipt(await h.read(ana, tracked)), 0), { ok: true });
  h.at(INITIAL + TTL - 1);
  assert.deepEqual(await h.sample(ana, validAtDeadline, 60000), { ok: true });
  h.at(INITIAL + TTL);
  assert.deepEqual(await h.sample(ana, expires, 0), { ok: false });
});

function assertLatency(summary, count) {
  assert.equal(summary.samples, count);
  assert.ok(Number.isSafeInteger(summary.p50UpperMs) && summary.p50UpperMs >= 0);
  assert.ok(Number.isSafeInteger(summary.p95UpperMs) && summary.p95UpperMs >= summary.p50UpperMs);
}

test('sync timing and outcomes have separate privacy thresholds and persist across a server restart', async t => {
  const h = await server(t);
  const [ana, bia, caio] = USERS;
  for (const uid of USERS) {
    for (let rev = 0; rev < (uid === ana ? 3 : 1); rev++) {
      const upload = await h.write(uid, rev, { opted: uid === ana });
      if (uid === ana) {
        assert.deepEqual(await h.sample(uid, validReceipt(upload), 10 + rev), { ok: true });
        assert.deepEqual(await h.sample(uid, validReceipt(await h.read(uid, { opted: true })), 100 + rev), { ok: true });
      } else assert.equal(upload.receipt, null);
    }
  }
  assert.equal((await h.write(ana, 0, { opted: true, status: 409 })).receipt, null);

  const firstThrough = INITIAL + HOUR;
  h.at(firstThrough + TTL);
  const first = await h.report();
  assert.equal(first.through, firstThrough);
  assert.equal(first.from, firstThrough - 30 * DAY);
  assertLatency(first.upload.server, 5);
  assert.equal(first.upload.device, null, 'three samples from one account stay hidden');
  assert.equal(first.upload.outcomes, null, 'an isolated conflict cannot be derived from the outcome totals');
  assert.deepEqual(first.download, { server: null, device: null, outcomes: null });

  const through = INITIAL + 2 * HOUR;
  h.at(through - 1);
  const late = [];
  for (const [index, uid] of [bia, caio].entries()) {
    assert.equal((await h.write(uid, 0, { opted: true, status: 409 })).receipt, null);
    late.push({ uid, receipt: validReceipt(await h.write(uid, 1, { opted: true })), ms: [300, 500][index] });
    late.push({ uid, receipt: validReceipt(await h.read(uid, { opted: true })), ms: [200, 600][index] });
  }
  for (const uid of USERS) {
    assert.equal((await h.write(uid, 0, { opted: true, body: { state: { workouts: false } }, status: 400 })).receipt, null);
    const saved = fs.readFileSync(h.stateFile(uid));
    fs.writeFileSync(h.stateFile(uid), 'broken profile fixture');
    assert.equal((await h.read(uid, { opted: true, status: 503 })).receipt, null);
    assert.equal((await h.write(uid, 0, { opted: true, status: 503 })).receipt, null);
    fs.writeFileSync(h.stateFile(uid), saved);
    await h.interruptWrite(uid);
    assert.deepEqual(fs.readFileSync(h.stateFile(uid)), saved);
  }

  h.at(through + 1);
  for (const { uid, receipt, ms } of late) assert.deepEqual(await h.sample(uid, receipt, ms), { ok: true });
  h.at(through + TTL);
  const report = await h.report();
  assert.equal(report.through, through);
  assertLatency(report.upload.server, 7);
  assertLatency(report.upload.device, 5);
  assert.ok(report.upload.device.p95UpperMs >= 500);
  assert.deepEqual(report.upload.outcomes, { completed: 7, conflicts: 3, rejected: 3, unavailable: 3, interrupted: 3 });
  assertLatency(report.download.server, 5);
  assertLatency(report.download.device, 5);
  assert.ok(report.download.device.p95UpperMs >= 600);
  assert.deepEqual(report.download.outcomes, { completed: 5, conflicts: 0, rejected: 0, unavailable: 3, interrupted: 0 });
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /sync-ana|sync-bia|sync-caio|broken profile|receipt|workouts/);
  for (const { receipt } of late) assert.equal(serialized.includes(receipt), false);

  const persisted = await h.flush();
  assert.doesNotMatch(persisted, /sync-ana|sync-bia|sync-caio|broken profile|workouts/);
  for (const { receipt } of late) assert.equal(persisted.includes(receipt), false);
  await h.restart();
  assert.deepEqual(await h.report(), report);
});
