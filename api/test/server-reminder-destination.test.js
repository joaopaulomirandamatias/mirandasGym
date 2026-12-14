import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { boundPort, writeState } from './helpers.mjs';
import { checkinPush } from '../checkin-reminder.js';
import { dayReminderPush, nudgePush, restTimerPush, testPush } from '../push-messages.js';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const userId = 'destination-owner';
const ORIGIN = 'http://localhost:8080';
const preferredBrowserId = 'workout-browser';
const DAY = '2026-06-08';

// The server refuses these private test endpoints before opening a socket. The rows it prunes
// show which subscriptions the real reminder tick attempted to send to.
const endpoint = name => `https://10.0.0.1/${name}`;
const sub = (name, deviceId, uid = userId) => ({
  userId: uid, endpoint: endpoint(name), keys: { p256dh: 'p', auth: 'a' }, ...(deviceId ? { deviceId } : {}),
});
const unsubscribed = sub('legacy');
const other = sub('other-browser', 'other-browser');
const chosen = sub('chosen', preferredBrowserId);
const rotated = sub('previous-endpoint', preferredBrowserId);
const otherAccount = sub('other-account', preferredBrowserId, 'another-account');
const pwa = name => ({ ...chosen, endpoint: `https://push.example/${name}` });

// Drive the real reminder tick and capture its attempts without a Web Push provider or a device.
const controlledPush = `
  import { createRequire } from 'node:module';
  const webpush = createRequire(process.cwd() + '/package.json')('web-push');
  const heldPushes = [];
  const attempts = [];
  const messages = [];
  webpush.sendNotification = async ({ endpoint, keys }, payload) => {
    attempts.push(endpoint);
    messages.push({ endpoint, payload: JSON.parse(payload) });
    console.log('push-attempt ' + endpoint);
    if (endpoint.includes('/waiting/') && keys.auth === 'a') {
      await new Promise(resolve => heldPushes.push(resolve));
    }
    const statusCode = Number(endpoint.split('/').at(-1));
    if (keys.auth === 'a' && (statusCode === 404 || statusCode === 410)) {
      throw Object.assign(new Error('Gone test subscription'), { statusCode });
    }
  };
  const setTimer = globalThis.setInterval;
  let reminderTick;
  globalThis.setInterval = (handler, ms, ...args) => {
    const timer = setTimer(handler, ms, ...args);
    if (ms === Number(process.env.REMINDER_TICK_MS)) {
      if (reminderTick) throw new Error('More than one reminder fixture interval');
      clearInterval(timer);
      reminderTick = handler;
    }
    return timer;
  };
  // Send attempts with the acknowledgement so stdout delivery cannot race the test.
  const acknowledge = action => setImmediate(() => process.send({ [action]: true, attempts, messages }));
  process.on('message', command => {
    if (command.tick === true && reminderTick) {
      reminderTick();
      acknowledge('tick');
    }
    if (command.releasePushes === true) {
      for (const release of heldPushes.splice(0)) release();
      acknowledge('releasePushes');
    }
  });
`;

async function server(t, subs, { manual = false, defaultLang = '', brand = '' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-reminder-destination-'));
  const dbPath = path.join(dataDir, 'db.json');
  const users = [userId, 'another-account'].map(id => ({ id, name: id }));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(dbPath, JSON.stringify({ users, creds: [], invites: [], subs }));
  const inject = manual ? ['--import', 'data:text/javascript,' + encodeURIComponent(controlledPush)] : [];
  const child = spawn(process.execPath, ['--import', './test/fake-clock.mjs', ...inject, 'server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN, RP_ID: 'localhost', RP_NAME: brand, REMINDER_TICK_MS: '60', DEFAULT_LANG: defaultLang },
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => log);
  const db = () => JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const api = `http://127.0.0.1:${port}`;
  const session = (kind, uid = userId) => {
    const content = `${uid}:${Date.now() + 86_400_000}:0:${kind}`;
    const signature = crypto.createHmac('sha256', SECRET).update(content).digest('base64url');
    return content + '.' + signature;
  };
  const post = async (route, body, uid) => {
    const result = await fetch(api + route, { method: 'POST', headers: {
      Origin: ORIGIN, Cookie: `gymsid=${session('c', uid)}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    assert.equal(result.status, 200);
  };
  let attempts = [];
  let messages = [];
  const command = async action => {
    const reply = once(child, 'message');
    child.send({ [action]: true });
    const [result] = await reply;
    assert.equal(result[action], true);
    assert.ok(Array.isArray(result.attempts));
    attempts = result.attempts;
    messages = result.messages;
  };
  return {
    read: () => db().subs.map(row => row.endpoint),
    subscriptionKeys: endpoint => db().subs.find(row => row.endpoint === endpoint)?.keys,
    recorded: key => db().users.find(user => user.id === userId)[key],
    attempts: () => attempts,
    messages: () => messages,
    write: (state, uid = userId) => writeState(dataDir, uid, state),
    post,
    log: () => log,
    async at(iso) {
      const now = Date.parse(iso);
      await new Promise(resolve => {
        const acknowledge = message => {
          if (message.now !== now) return;
          child.off('message', acknowledge);
          resolve();
        };
        child.on('message', acknowledge);
        child.send({ now });
      });
    },
    subscribe: ({ endpoint, keys, deviceId }) => post('/api/push/subscribe', { subscription: { endpoint, keys }, deviceId }),
    unsubscribe: ({ endpoint }) => post('/api/push/unsubscribe', { endpoint }),
    tick: () => command('tick'),
    releasePushes: () => command('releasePushes'),
    async nativeCancellation(date, time) {
      const params = new URLSearchParams({ date, timeZone: 'UTC', workoutAt: time, nudgeAt: time, checkinAt: time });
      const reply = await fetch(`${api}/api/nudge-check?${params}`, { headers: { Authorization: `Bearer ${session('b')}` } });
      assert.equal(reply.status, 200);
      return (await reply.json()).cancel;
    },
  };
}

function due(variant, reminderPolicy) {
  const routine = { id: 'r1', name: 'Push', ex: [] };
  const state = { reminderPolicy, routines: [routine], workouts: [], week: Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, routine.id])) };
  if (variant === 'checkin') return { ...state, checkinReminder: {
    on: true, tz: 'UTC', time: '20:01', items: { weight: { every: 1, since: '2026-06-07' } },
  } };
  if (variant === 'nudge') return { ...state, workouts: [{ id: 'w1', d: '2026-06-07', routineId: 'r1' }],
    reminder: { on: true, time: '08:00', tz: 'UTC', nudge: true } };
  return { ...state, reminder: { on: true, time: '20:01', tz: 'UTC' } };
}

async function until(h, condition) {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) await wait(30);
  assert.ok(condition(), h.log());
}

test('workout, nudge and check-in use only the latest endpoint of the chosen browser', async t => {
  for (const variant of ['workout', 'nudge', 'checkin']) {
    await t.test(variant, async t => {
      const h = await server(t, [rotated, unsubscribed, other, chosen, otherAccount]);
      await h.at(`${DAY}T20:05:00Z`);
      h.write(due(variant, { preferredBrowserId }));
      await until(h, () => !h.read().includes(chosen.endpoint));
      assert.deepEqual(h.read(), [rotated.endpoint, unsubscribed.endpoint, other.endpoint, otherAccount.endpoint]);
    });
  }
});

test('scheduled and test pushes honor the instance language without overriding an explicit profile language', async t => {
  const automatic = pwa('automatic');
  const explicit = { ...pwa('explicit'), userId: otherAccount.userId };
  for (const [kind, expected] of [
    ['workout', (lang, state) => dayReminderPush(lang, state.routines[0])],
    ['nudge', (lang, state) => nudgePush(lang, 'friendly', state.routines[0], DAY)],
    ['checkin', lang => checkinPush(lang, 'measure')],
  ]) await t.test(kind, async t => {
    const h = await server(t, [automatic, explicit], { manual: true, defaultLang: 'pt-BR' });
    const plan = due(kind, { preferredBrowserId });
    h.write({ ...plan, lang: 'en', langAuto: true });
    h.write({ ...plan, lang: 'en', langAuto: false }, explicit.userId);
    await h.at(`${DAY}T20:05:00Z`);
    await h.tick();
    assert.deepEqual(h.messages(), [
      { endpoint: automatic.endpoint, payload: expected('pt-BR', plan) },
      { endpoint: explicit.endpoint, payload: expected('en', plan) },
    ]);
    for (const [browser, lang] of [[automatic, 'pt-BR'], [explicit, 'en']]) {
      await h.post('/api/push/test', {}, browser.userId);
      await h.post('/api/push/test-device', { deviceId: browser.deviceId }, browser.userId);
      await h.tick();
      const expectedTest = { endpoint: browser.endpoint, payload: { ...testPush(lang), title: 'BudBoost' } };
      assert.deepEqual(h.messages().slice(-2), [expectedTest, expectedTest]);
    }
  });
});

test('a pending rest timer uses the language last synchronized before delivery', async t => {
  const browser = pwa('rest');
  const h = await server(t, [browser], { manual: true, defaultLang: 'pt-BR' });
  h.write({ lang: 'en', langAuto: true });
  await h.post('/api/push/rest-timer', { deviceId: browser.deviceId, seconds: 1 });
  await until(h, () => h.log().split('push-attempt ').length === 2);
  await h.tick();
  assert.deepEqual(h.messages(), [{ endpoint: browser.endpoint, payload: restTimerPush('pt-BR') }]);

  await h.post('/api/push/rest-timer', { deviceId: browser.deviceId, seconds: 1 });
  h.write({ lang: 'en', langAuto: false });
  await until(h, () => h.log().split('push-attempt ').length === 3);
  await h.tick();
  assert.deepEqual(h.messages().at(-1), { endpoint: browser.endpoint, payload: restTimerPush('en') });
});

test('a nudge uses the instance brand only for an unnamed routine', async t => {
  const unnamed = pwa('unnamed-routine');
  const named = { ...pwa('named-routine'), userId: otherAccount.userId };
  const h = await server(t, [unnamed, named], { manual: true, defaultLang: 'pt-BR', brand: 'Estúdio Águia' });
  const state = { ...due('nudge', { preferredBrowserId }), lang: 'pt-BR',
    workouts: [{ id: 'w1', d: '2026-12-13', routineId: 'r1' }] };
  h.write({ ...state, routines: [{ ...state.routines[0], name: '' }] });
  h.write({ ...state, routines: [{ ...state.routines[0], name: 'Treino openGym' }] }, named.userId);
  await h.at('2026-12-14T20:05:00Z');
  await h.tick();
  assert.deepEqual(h.messages().map(({ endpoint, payload }) => [endpoint, payload.tag, payload.body]), [
    [unnamed.endpoint, 'nudge', 'Hoje não teve Estúdio Águia? Amanhã até um treino curto conta.'],
    [named.endpoint, 'nudge', 'Hoje não teve Treino openGym? Amanhã até um treino curto conta.'],
  ]);
});

test('old profiles still reach every subscribed browser of the account', async t => {
  const h = await server(t, [unsubscribed, other, chosen, otherAccount]);
  await h.at(`${DAY}T20:05:00Z`);
  h.write(due('workout'));
  await until(h, () => h.read().length === 1);
  assert.deepEqual(h.read(), [otherAccount.endpoint]);
});

test('each kind uses its own chosen weekdays in the reminder time zone and keeps the browser destination', async t => {
  const kinds = [['workout', 'workoutDays', 'lastReminder'], ['nudge', 'nudgeDays', 'lastNudge'], ['checkin', 'checkinDays', 'lastCheckin']];
  for (const [kind, field, marker] of kinds) {
    await t.test(kind, async t => {
      const h = await server(t, [unsubscribed, other, chosen]);
      const preference = { preferredBrowserId, workoutDays: [1], nudgeDays: [1], checkinDays: [1], [field]: [2] };
      const state = due(kind, preference);
      const configured = kind === 'checkin' ? state.checkinReminder : state.reminder;
      configured.tz = 'America/Belem';
      if (kind !== 'nudge') configured.time = '21:01';
      // Tuesday in UTC is still Monday in the zone that owns the reminder.
      await h.at('2026-06-09T00:05:00Z');
      h.write(state);
      await until(h, () => h.recorded(marker) === '2026-06-08');
      assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, chosen.endpoint]);

      await h.at('2026-06-10T00:05:00Z');
      await until(h, () => !h.read().includes(chosen.endpoint));
      assert.equal(h.recorded(marker), '2026-06-09');
      assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint]);
    });
  }
});

test('the preferred browser respects quiet hours; unsubscribing it does not redirect delivery until the choice is cleared', async t => {
  const h = await server(t, [unsubscribed, other, chosen, otherAccount], { manual: true });
  await h.at(`${DAY}T20:05:00Z`);
  h.write(due('workout', { preferredBrowserId, quiet: { on: true, from: '19:30', to: '21:00', timeZone: 'UTC' } }));
  await h.tick();
  assert.equal(h.recorded('lastReminder'), DAY);
  assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, chosen.endpoint, otherAccount.endpoint]);

  await h.unsubscribe(chosen);
  h.write(due('workout', { preferredBrowserId }));
  await h.at('2026-06-09T20:05:00Z');
  await h.tick();
  assert.equal(h.recorded('lastReminder'), DAY);
  assert.deepEqual(h.read(), [unsubscribed.endpoint, other.endpoint, otherAccount.endpoint]);

  h.write(due('workout', { preferredBrowserId: null }));
  await h.at('2026-06-10T20:05:00Z');
  await h.tick();
  assert.deepEqual(h.read(), [otherAccount.endpoint]);
});

for (const [kind, marker] of [['workout', 'lastReminder'], ['nudge', 'lastNudge'], ['checkin', 'lastCheckin']]) {
  test(`a renewed PWA subscription receives the pending ${kind} only once and within its window`, async t => {
    const h = await server(t, [other, otherAccount], { manual: true });
    h.write(due(kind, { preferredBrowserId }));
    await h.at(`${DAY}T20:02:00Z`);
    await h.tick();
    assert.equal(h.recorded(marker), undefined);
    assert.deepEqual(h.read(), [other.endpoint, otherAccount.endpoint]);
    assert.deepEqual(await h.nativeCancellation(DAY, Date.parse(`${DAY}T20:03:00Z`)), ['workout', 'nudge', 'checkin']);

    const renewed = pwa('renewed');
    await h.subscribe(renewed);
    await h.at(`${DAY}T20:06:00Z`);
    await h.tick();
    await h.tick();
    assert.equal(h.recorded(marker), DAY);
    assert.deepEqual(h.attempts(), [renewed.endpoint]);

    await h.unsubscribe(renewed);
    await h.at('2026-06-09T20:05:00Z');
    await h.tick();
    assert.equal(h.recorded(marker), DAY);
    await h.at(kind === 'nudge' ? '2026-06-09T21:31:00Z' : '2026-06-09T20:17:00Z');
    await h.subscribe(renewed);
    await h.tick();
    assert.deepEqual(h.attempts(), [renewed.endpoint]);
    assert.deepEqual(h.read(), [other.endpoint, otherAccount.endpoint, renewed.endpoint]);
  });
}

test('an already attempted push stays settled after a 404 or 410 and a replacement subscription', async t => {
  const h = await server(t, [other], { manual: true });
  h.write(due('workout', { preferredBrowserId }));
  const replacement = pwa('replacement');
  const attempts = [];
  for (const [date, code] of [[DAY, 404], ['2026-06-09', 410]]) {
    const old = pwa(String(code));
    await h.at(`${date}T20:02:00Z`);
    await h.subscribe(old);
    await h.tick();
    attempts.push(old.endpoint);
    assert.equal(h.recorded('lastReminder'), date);
    assert.deepEqual(h.read(), [other.endpoint]);
    await h.subscribe(replacement);
    await h.at(`${date}T20:06:00Z`);
    await h.tick();
    assert.deepEqual(h.attempts(), attempts);
    await h.unsubscribe(replacement);
  }
});

test('a delayed 410 does not remove a renewed subscription at the same endpoint', async t => {
  const old = pwa('waiting/410');
  const renewed = { ...old, keys: { p256dh: 'new-public-key', auth: 'new-auth' } };
  const h = await server(t, [other, old], { manual: true });
  h.write(due('workout', { preferredBrowserId }));
  await h.at(`${DAY}T20:02:00Z`);
  await h.tick();
  assert.deepEqual(h.attempts(), [old.endpoint]);
  assert.equal(h.recorded('lastReminder'), DAY);

  await h.subscribe(renewed);
  await h.releasePushes();
  assert.deepEqual(h.read(), [other.endpoint, renewed.endpoint]);
  assert.deepEqual(h.subscriptionKeys(renewed.endpoint), renewed.keys);
  await h.tick();
  assert.deepEqual(h.attempts(), [old.endpoint]);

  await h.at('2026-06-09T20:02:00Z');
  await h.tick();
  assert.deepEqual(h.attempts(), [old.endpoint, renewed.endpoint]);
  assert.equal(h.recorded('lastReminder'), '2026-06-09');
});

test('does not start a queued push after its browser unsubscribes', async t => {
  const held = Array.from({ length: 6 }, (_, i) => ({ ...pwa(`waiting/${i}`), deviceId: `browser-${i}` }));
  const removed = pwa('removed-before-send');
  const h = await server(t, [...held, removed], { manual: true });
  h.write(due('workout', {}));
  await h.at(`${DAY}T20:02:00Z`);
  await h.tick();
  assert.deepEqual(h.attempts(), held.map(row => row.endpoint));

  await h.unsubscribe(removed);
  await h.releasePushes();
  assert.deepEqual(h.attempts(), held.map(row => row.endpoint));
});

test('a changed browser choice wins, and a policy skip stays settled even when the destination comes back', async t => {
  const h = await server(t, [other], { manual: true });
  const original = pwa('original');
  const current = { ...pwa('current'), deviceId: 'current-browser' };
  h.write(due('workout', { preferredBrowserId }));
  await h.at(`${DAY}T20:02:00Z`);
  await h.tick();
  assert.equal(h.recorded('lastReminder'), undefined);
  h.write(due('workout', { preferredBrowserId: current.deviceId }));
  await h.subscribe(original);
  await h.subscribe(current);
  await h.tick();
  assert.deepEqual(h.attempts(), [current.endpoint]);

  await h.unsubscribe(current);
  await h.at('2026-06-09T20:02:00Z');
  h.write(due('workout', { preferredBrowserId: current.deviceId, pauseUntil: Date.parse('2026-06-09T20:03:00Z') }));
  await h.tick();
  assert.equal(h.recorded('lastReminder'), '2026-06-09');
  h.write(due('workout', { preferredBrowserId: current.deviceId }));
  await h.subscribe(current);
  await h.at('2026-06-09T20:06:00Z');
  await h.tick();
  assert.deepEqual(h.attempts(), [current.endpoint]);
});
