import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort, eventually } from './helpers.mjs';

const ORIGIN = 'https://budboost.test';
const INITIAL = Date.parse('2026-12-13T13:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SETTLE = 120_000;
const METRICS = '/api/admin/training-metrics';
const DATA = '/api/data';
const USERS = ['restore-ana', 'restore-bia', 'restore-caio'];
const OWNER = 'restore-owner';
const ADMIN = 'restore-admin';

async function server(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-recovery-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const users = USERS.map(id => ({ id, name: `Private ${id}` }));
  users.push({ id: OWNER, name: 'Private Owner', owner: true, admin: true }, { id: ADMIN, name: 'Private Admin', admin: true });
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  const stateFile = uid => path.join(dir, `state-${uid}.json`);
  const profile = uid => JSON.parse(fs.readFileSync(stateFile(uid), 'utf8'));
  const clock = path.join(dir, 'clock');
  const preload = path.join(dir, 'fixture.mjs');
  const failFlag = path.join(dir, 'fail-next-recovery-write');
  const flushFlag = path.join(dir, 'flush-recovery-fixture');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    Date.now = () => Number(fs.readFileSync(process.env.RECOVERY_FIXTURE_CLOCK, 'utf8'));
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      const flag = process.env.RECOVERY_FIXTURE_FAIL_FLAG;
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
      const timer = setInterval(() => {
        const flag = process.env.RECOVERY_FIXTURE_FLUSH_FLAG;
        if (!fs.existsSync(flag)) return;
        clearInterval(timer);
        callback(...args);
        fs.unlinkSync(flag);
      }, 10);
      return timer;
    };
  `);
  const setTime = time => fs.writeFileSync(clock, String(time));
  setTime(INITIAL);

  let child, port;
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
        BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0', RECOVERY_FIXTURE_CLOCK: clock,
        RECOVERY_FIXTURE_FAIL_FLAG: failFlag, RECOVERY_FIXTURE_FLUSH_FLAG: flushFlag },
    });
    let log = '';
    child.stdout.on('data', chunk => log += chunk);
    child.stderr.on('data', chunk => log += chunk);
    port = await boundPort(child, () => log);
  }
  await start();
  const cookie = uid => {
    const claim = `${uid}:${INITIAL + 62 * DAY}:0:c`;
    return `__Host-gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
  };
  async function request(route, { uid, body, status = 200 } = {}) {
    const headers = { Origin: ORIGIN, 'Content-Type': 'application/json' };
    if (uid) headers.Cookie = cookie(uid);
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'PUT', headers, body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${route} ${JSON.stringify(payload)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return payload;
  }
  async function write(uid, workouts, recovery, { baseRev, stamped = true, status = 200 } = {}) {
    const rev = baseRev ?? (fs.existsSync(stateFile(uid)) ? profile(uid)._rev : 0);
    return request(DATA, { uid, status, body: { baseRev: rev, state: { workouts, routines: [] }, stamped, recovery } });
  }

  return {
    async at(time) {
      // The PUT responds before recording recovery metrics. Let the child finish that work before moving its clock.
      await request(METRICS, { uid: OWNER });
      setTime(time);
    },
    request, profile, stateFile, write,
    report: async () => (await request(METRICS, { uid: OWNER })).recovery,
    failWrite(uid) { fs.writeFileSync(failFlag, stateFile(uid)); },
    async restart() { await stop(); await start(); },
    async flush() {
      fs.writeFileSync(flushFlag, 'flush');
      await eventually(() => !fs.existsSync(flushFlag));
      return fs.readFileSync(path.join(dir, 'sync-metrics.json'), 'utf8');
    },
  };
}

const workout = (id, w = 20, extra) => ({
  id, d: '2026-12-12', name: 'Private workout fixture', entries: [{ id: 'fixture-exercise', sets: [{ w, r: 8, done: true }] }], ...extra,
});
const totals = (operations, added, updated) => ({ operations, added, updated });
const window = (through, fields = {}) => ({ from: through - 30 * DAY, through, offline: null, backup: null, serverCopy: null, ...fields });
function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([key, row]) => [key, reverseKeys(row)]));
  return value;
}

test('only recovery changes that survive a durable write enter the source totals', async t => {
  const h = await server(t);
  await h.request(METRICS, { status: 401 });
  await h.request(METRICS, { uid: ADMIN, status: 403 });
  await h.request(METRICS, { uid: USERS[0], status: 403 });
  const privateIds = [];

  for (const [index, uid] of USERS.entries()) {
    const offlineEdit = `private-offline-existing-${uid}`;
    const offlineAdd = `private-offline-new-${uid}`;
    const backupAdd = 8_891_123_456_701 + index;
    const serverEdit = `private-copy-existing-${uid}`;
    const removed = `private-delete-${uid}`;
    const untracked = `private-unclaimed-${uid}`;
    const phantom = `private-absent-${uid}`;
    const attempted = `private-failed-write-${uid}`;
    privateIds.push(offlineEdit, offlineAdd, backupAdd, serverEdit, removed, untracked, phantom, attempted);
    await h.write(uid, [workout(offlineEdit), workout(serverEdit), workout(removed)]);

    const recovery = { offline: [offlineAdd, offlineEdit, phantom], backup: [backupAdd], serverCopy: [serverEdit] };
    const recovered = [workout(offlineEdit, 24), workout(serverEdit, 25, { _f: { entries: INITIAL + 30 } }), workout(removed), workout(offlineAdd),
      workout(backupAdd), workout(untracked)];
    assert.equal((await h.write(uid, recovered, recovery)).ok, true);
    assert.deepEqual(h.profile(uid).workouts.map(row => row.id), recovered.map(row => row.id));
    assert.equal(Object.hasOwn(h.profile(uid), 'recovery'), false);

    const oldCopy = recovered.map(row => row.id === serverEdit ? workout(serverEdit, 20, { _f: { entries: INITIAL - 1 } }) : row);
    await h.write(uid, oldCopy, { serverCopy: [serverEdit] }, { stamped: false });
    assert.equal(h.profile(uid).workouts.find(row => row.id === serverEdit).entries[0].sets[0].w, 25,
      'the accepted old-client copy does not restore a stale value over the stamped server entry');

    await h.write(uid, recovered, recovery);
    const reordered = recovered.map(row => ({ ...reverseKeys(row), _ts: INITIAL + 200, _f: { name: INITIAL + 120 }, _u: { name: true } }));
    await h.write(uid, reordered, recovery);
    const remaining = recovered.filter(row => row.id !== removed);
    await h.write(uid, remaining, { offline: [removed], backup: [backupAdd] });
    assert.equal(h.profile(uid).workouts.some(row => row.id === removed), false);

    const next = [...remaining, workout(attempted)];
    const before = h.profile(uid);
    assert.equal((await h.write(uid, next, { offline: [attempted] }, { baseRev: 0, status: 409 })).rev, before._rev);
    assert.deepEqual(h.profile(uid), before);
    h.failWrite(uid);
    await h.write(uid, next, { offline: [attempted] }, { status: 500 });
    assert.deepEqual(h.profile(uid), before);
    const saved = fs.readFileSync(h.stateFile(uid));
    fs.writeFileSync(h.stateFile(uid), '{bad fixture');
    await h.write(uid, next, { offline: [attempted] }, { baseRev: before._rev, status: 503 });
    assert.equal(fs.readFileSync(h.stateFile(uid), 'utf8'), '{bad fixture');
    fs.writeFileSync(h.stateFile(uid), saved);

    const malformed = [
      id => ({ offline: [id], backup: [id] }),
      id => ({ serverCopy: [id, id] }),
      id => ({ offline: [id, 'métrica sem ASCII'] }),
      id => ({ backup: [id, ...Array.from({ length: 4096 }, (_, n) => `missing-${n}`)] }),
    ];
    for (const [n, annotate] of malformed.entries()) {
      const id = `private-invalid-${uid}-${n}`;
      privateIds.push(id);
      const state = [...h.profile(uid).workouts, workout(id)];
      assert.equal((await h.write(uid, state, annotate(id))).ok, true, 'an invalid annotation does not refuse a valid sync');
      assert.equal(h.profile(uid).workouts.some(row => row.id === id), true);
    }
  }

  const through = INITIAL + HOUR;
  await h.at(through + SETTLE);
  const report = await h.report();
  assert.deepEqual(report, window(through, { offline: totals(3, 3, 3), backup: totals(3, 3, 0), serverCopy: totals(3, 0, 3) }));
  const persisted = await h.flush();
  for (const value of [JSON.stringify(report), persisted]) {
    assert.doesNotMatch(value, /Private workout|fixture-exercise|restore-ana|restore-bia|restore-caio/);
    for (const id of privateIds) assert.equal(value.includes(String(id)), false);
  }
  await h.restart();
  assert.deepEqual(await h.report(), report);
});

test('a recovery source needs distinct accounts in each nonzero subtotal and only uses mature UTC hours', async t => {
  const h = await server(t);
  const [ana, bia, caio] = USERS;
  for (const uid of USERS) {
    const existing = `private-existing-${uid}`;
    const recovered = `private-recovered-${uid}`;
    await h.write(uid, [workout(existing)]);
    const state = [workout(existing, uid === ana ? 21 : 20), workout(recovered)];
    await h.write(uid, state, { offline: uid === ana ? [existing, recovered] : [recovered] });
  }
  for (const weight of [22, 23]) {
    const existing = 'private-existing-restore-ana';
    const state = h.profile(ana).workouts.map(row => row.id === existing ? workout(existing, weight) : row);
    await h.write(ana, state, { offline: [existing] });
  }
  for (const n of [1, 2, 3]) {
    const backup = `private-backup-ana-${n}`;
    await h.write(ana, [...h.profile(ana).workouts, workout(backup)], { backup: [backup] });
  }
  let through = INITIAL + HOUR;
  await h.at(through + SETTLE);
  assert.deepEqual(await h.report(), window(through), 'three operations or edits from one account cannot make a source visible');

  for (const uid of [bia, caio]) {
    const existing = `private-existing-${uid}`;
    const state = h.profile(uid).workouts.map(row => row.id === existing ? workout(existing, 24) : row);
    await h.write(uid, state, { offline: [existing] });
  }
  through += HOUR;
  await h.at(through + SETTLE);
  const visible = await h.report();
  assert.deepEqual(visible, window(through, { offline: totals(7, 3, 5) }));
  await h.at(through + 30 * DAY + SETTLE);
  assert.deepEqual(await h.report(), window(through + 30 * DAY));
});
