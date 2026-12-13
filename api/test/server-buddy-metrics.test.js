import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boundPort } from './helpers.mjs';

const ORIGIN = 'https://budboost.test';
const INITIAL = Date.parse('2026-12-13T13:00:00Z');
const MINUTE = 60_000;
const DAY = 86_400_000;
const METRICS = '/api/admin/buddy-metrics';
const FEEDBACK = '/api/buddy/feedback';
const PARTICIPANTS = ['ana', 'bia', 'caio', 'davi', 'eva', 'flavio'];

async function server(t, { observeUsage = false, costRates = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-buddy-metrics-'));
  const secret = randomBytes(32).toString('hex');
  const users = PARTICIPANTS.map(id => ({ id, name: `Perfil privado ${id}` }));
  users.push({ id: 'owner', name: 'Proprietária de teste', owner: true, admin: true },
    { id: 'admin', name: 'Administrador de teste', admin: true },
    { id: 'unreadable', name: 'Conta fictícia sem leitura' });
  fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));

  const clock = path.join(dir, 'clock');
  const preload = path.join(dir, 'provider.mjs');
  const providerCalls = path.join(dir, 'provider-calls');
  let time;
  const setTime = next => {
    time = next;
    fs.writeFileSync(clock, String(time));
  };
  setTime(INITIAL);
  fs.writeFileSync(preload, `
    import { appendFileSync, readFileSync } from 'node:fs';
    Date.now = () => Number(readFileSync(process.env.BUDDY_TEST_CLOCK, 'utf8'));
    globalThis.fetch = async (url, options) => {
      if (String(url) !== 'https://api.openai.com/v1/chat/completions' || options?.method !== 'POST') {
        throw new Error('Provider network disabled in test');
      }
      appendFileSync(process.env.BUDDY_TEST_CALLS, '.');
      const measured = process.env.BUDDY_TEST_OBSERVE_USAGE === '1' && !options.body.includes('sem consumo');
      const envelope = measured ? {
        model: 'fixture-chat-2026', service_tier: 'default',
        usage: { prompt_tokens: 1000, completion_tokens: 250, total_tokens: 1250,
          prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 50 } }
      } : {};
      if (options.body.includes('falha simulada')) {
        return Response.json({ ...envelope, error: { message: 'Falha de teste' } }, { status: 503 });
      }
      const content = JSON.stringify({ answer: 'Resposta privada de teste do Buddy.', sourceIds: [] });
      return Response.json({ ...envelope, choices: [{ message: { content }, finish_reason: 'stop' }] });
    };
  `);
  const child = spawn(process.execPath, ['--import', preload, 'server.js'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BUDDY_TEST_CLOCK: clock, BUDDY_TEST_CALLS: providerCalls, DATA_DIR: dir,
      ORIGIN, RP_ID: 'budboost.test', PORT: '0', ALLOW_GUEST: '0', ADMIN_UIDS: '', FIRST_USER_ADMIN: '0',
      BUDDY_ENABLED: '1', OPENAI_API_KEY: 'test-fixture-never-sent', BUDDY_PROGRESS_EMAIL: '0',
      BUDDY_TEST_OBSERVE_USAGE: observeUsage ? '1' : '0', BUDDY_COST_RATES_JSON: costRates,
      BUDDY_PROGRESS_PUSH: '0', BUDDY_PROGRESS_WHATSAPP: '0' },
  });
  let log = '';
  child.stdout.on('data', chunk => log += chunk);
  child.stderr.on('data', chunk => log += chunk);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await boundPort(child, () => log);
  async function request(uid, route, { method = 'GET', body, origin = ORIGIN, status = 200 } = {}) {
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    if (uid) {
      const claim = `${uid}:${INITIAL + 62 * DAY}:0`;
      headers.Cookie = `__Host-gymsid=${claim}.${createHmac('sha256', secret).update(claim).digest('base64url')}`;
    }
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers, body: JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, status, `${method} ${route} ${JSON.stringify(value)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return value;
  }
  return { dir, request, setTime, requestId: () => `${time}-${randomUUID()}`, calls: () => fs.statSync(providerCalls).size };
}

test('the owner sees session and feedback totals from real Buddy routes with no provider data in the report', async t => {
  const { dir, request, setTime, requestId, calls } = await server(t);
  await request(null, METRICS, { status: 401 });
  await request('ana', METRICS, { status: 403 });
  await request('admin', METRICS, { status: 403 });
  const empty = await request('owner', METRICS);
  assert.deepEqual(empty, { generatedAt: INITIAL, from: INITIAL - 30 * DAY, partial: false,
    usage: null, usefulness: null, pricingConfigured: false, cost: null, creditReconciliation: null });

  const answerIds = new Map();
  for (const uid of PARTICIPANTS) {
    await request('owner', '/api/admin/buddy/access', { method: 'POST', body: { userId: uid, plan: 'buddy', credits: 12 } });
    const buddy = await request(uid, '/api/buddy');
    await request(uid, '/api/buddy/consent', { method: 'POST', body: { accepted: true, version: buddy.disclosure.version } });
    const body = { requestId: requestId(), question: `Pergunta privada de teste de ${uid}.` };
    const first = await request(uid, '/api/buddy/chat', { method: 'POST', body });
    assert.equal(first.message.feedback, null);
    assert.equal(first.credits, 11);
    const replay = await request(uid, '/api/buddy/chat', { method: 'POST', body });
    assert.equal(replay.replayed, true);
    assert.equal(replay.credits, 11);
    answerIds.set(uid, body.requestId);
    if (answerIds.size === 2) assert.equal((await request('owner', METRICS)).creditReconciliation, null);
  }
  assert.equal(calls(), 6);
  const rating = (uid, id, value, status = 200, origin) =>
    request(uid, FEEDBACK, { method: 'PUT', body: { requestId: id, rating: value }, status, origin });
  await rating('bia', answerIds.get('ana'), 'useful', 404);
  await rating('ana', answerIds.get('ana'), 'useful', 403, 'https://foreign.test');
  await rating('ana', answerIds.get('ana'), 'word', 400);
  for (const [index, uid] of PARTICIPANTS.entries()) {
    const value = index < 3 ? 'useful' : 'not-useful';
    const requestId = answerIds.get(uid);
    assert.deepEqual(await rating(uid, requestId, value), { requestId, rating: value });
  }
  assert.deepEqual(await rating('ana', answerIds.get('ana'), null), { requestId: answerIds.get('ana'), rating: null });
  assert.equal((await request('owner', METRICS)).usefulness, null);
  await rating('ana', answerIds.get('ana'), 'useful');
  const ana = await request('ana', '/api/buddy');
  assert.equal(ana.history[0].feedback, 'useful');
  assert.equal(ana.credits, 11);

  setTime(INITIAL + 29 * MINUTE);
  const send = (question, status = 200) => request('ana', '/api/buddy/chat', {
    method: 'POST', body: { requestId: requestId(), question }, status,
  });
  await send('Pergunta privada durante a sessão.');
  setTime(INITIAL + 59 * MINUTE);
  await send('Pergunta privada em outra sessão.');
  setTime(INITIAL + 60 * MINUTE);
  await send('falha simulada', 502);
  assert.equal(calls(), 9);
  const snapshot = await request('owner', METRICS + '?userId=ana&from=1970-01-01');
  const { cost, creditReconciliation, ...withActivity } = snapshot;
  assert.deepEqual(withActivity, {
    generatedAt: INITIAL + 60 * MINUTE, from: INITIAL + 60 * MINUTE - 30 * DAY, partial: false,
    usage: { conversationsStarted: 7, repliesCompleted: 8 }, usefulness: { rated: 6, useful: 3 }, pricingConfigured: false,
  });
  assert.equal(cost.attempts, 9);
  assert.equal(cost.measuredAttempts, 0);
  assert.equal(cost.estimatedUsdMicros, null);
  const reconciled = { attempts: 9, matched: 9, pending: 0, discrepancies: 0, unverifiable: 0 };
  assert.deepEqual(creditReconciliation, { ...reconciled, wallets: [{ wallet: 'manual', ...reconciled }] });
  const serializedCredits = JSON.stringify(creditReconciliation);
  for (const id of answerIds.values()) assert.equal(serializedCredits.includes(id), false);
  assert.doesNotMatch(serializedCredits, /ana|Pergunta|Resposta|orderId|requestId|userId/);
  assert.equal(calls(), 9);

  const name = createHash('sha256').update('unreadable').digest('hex') + '.enc';
  fs.writeFileSync(path.join(dir, 'buddy', name), 'unreadable');
  const partial = await request('owner', METRICS);
  assert.deepEqual(partial, { ...snapshot, partial: true });
  assert.equal((await request('ana', '/api/buddy/history', { method: 'DELETE' })).history.length, 0);
  await rating('ana', answerIds.get('ana'), 'useful', 404);
  const remaining = await request('owner', METRICS);
  assert.deepEqual(remaining.usage, { conversationsStarted: 5, repliesCompleted: 5 });
  assert.equal(remaining.usefulness, null);
  assert.deepEqual(remaining.creditReconciliation, creditReconciliation);
  setTime(INITIAL + 32 * DAY);
  const aged = await request('owner', METRICS);
  assert.equal(aged.usage, null);
  assert.equal(aged.usefulness, null);
  assert.equal(aged.creditReconciliation, null);
});

test('provider cost covers measured failures and excludes unmeasured calls from a closed conversation average', async t => {
  const rates = [{
    version: 'fixture-1', validFrom: INITIAL - DAY, model: 'fixture-chat-2026', serviceTier: 'default',
    inputUsdMicrosPerMillion: 2_000_000, cachedInputUsdMicrosPerMillion: 1_000_000,
    cacheWriteUsdMicrosPerMillion: 3_000_000, outputUsdMicrosPerMillion: 5_000_000
  }];
  const { request, setTime, requestId, calls } = await server(t, { observeUsage: true, costRates: JSON.stringify(rates) });
  for (const [index, uid] of PARTICIPANTS.entries()) {
    await request('owner', '/api/admin/buddy/access', { method: 'POST', body: { userId: uid, plan: 'buddy', credits: 3 } });
    const buddy = await request(uid, '/api/buddy');
    await request(uid, '/api/buddy/consent', { method: 'POST', body: { accepted: true, version: buddy.disclosure.version } });
    const question = index === 0 ? 'falha simulada com consumo informado' : index < 3 ? 'com consumo' : 'sem consumo';
    await request(uid, '/api/buddy/chat', { method: 'POST', body: { requestId: requestId(), question }, status: index === 0 ? 502 : 200 });
    const after = await request(uid, '/api/buddy');
    assert.equal(after.credits, index === 0 ? 3 : 2);
  }
  const open = await request('owner', METRICS);
  assert.equal(open.pricingConfigured, true);
  assert.equal(open.cost.conversations, null);
  setTime(INITIAL + 30 * MINUTE);
  const closed = await request('owner', METRICS);
  assert.deepEqual(closed.cost, {
    attempts: 6, measuredAttempts: 3, pricedAttempts: 3, estimatedUsdMicros: 9600,
    tokens: { input: 3000, output: 750, cachedInput: 300, cacheWrite: 150 },
    conversations: { closed: 6, priced: 3, averageUsdMicros: 3200 },
  });
  assert.equal(calls(), 6);
  assert.doesNotMatch(JSON.stringify(closed), /fixture-chat|fixture-1|Pergunta privada|Resposta privada/);
});
