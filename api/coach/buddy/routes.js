import { createHash } from 'node:crypto';
import { createWindow } from '../../rate-limit.js';
import { answerBuddy, MAX_QUESTION_CHARS } from './index.js';
import { BuddyStorageError, createBuddyStore, REQUEST_AGE_MS } from './store.js';

const MINUTE = 60 * 1000;
const MAX_CLOCK_AHEAD_MS = 5 * MINUTE;
const MAX_HISTORY_EXCHANGES = 50;
const MAX_CREDITS = 100000;
const MAX_EXPIRES_AT = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const MAX_DAILY_REQUESTS = 30;
const MAX_ACTIVE_REQUESTS = 4;
const TIMEOUT_MS = 25000;
const PRICE = 1;
const ID = /^([1-9][0-9]{12})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const PLANS = new Set(['none', 'buddy']);
const DISCLOSURE = {
  version: 1,
  provider: 'OpenAI',
  text: 'Ao continuar, você permite que o BudBoost envie à OpenAI a pergunta e até seis mensagens recentes deste chat para elaborar uma resposta. Até 50 trocas recentes ficam na sua conta. Você pode apagar o histórico ou revogar a permissão a qualquer momento. Evite incluir dados pessoais ou informações de saúde sensíveis.'
};

const ERRORS = {
  'not-signed-in': [401, 'Entre para usar o Buddy.'],
  'buddy-off': [503, 'O Buddy está indisponível nesta instância.'],
  'invalid-request': [400, 'Envie uma pergunta válida e um identificador de mensagem válido.'],
  'stale-request': [400, 'O identificador da mensagem expirou ou o relógio do aparelho está adiantado.'],
  'invalid-consent': [400, 'Informe se você aceita enviar mensagens ao provedor.'],
  'consent-changed': [409, 'Leia o aviso atualizado antes de aceitar.'],
  'consent-required': [403, 'Autorize o envio ao provedor antes de conversar com o Buddy.'],
  'plan-required': [403, 'Seu plano atual precisa incluir acesso ao Buddy.'],
  'insufficient-credits': [402, 'Seus créditos do Buddy acabaram.'],
  'request-conflict': [409, 'Este identificador já foi usado para outra pergunta.'],
  pending: [409, 'O Buddy ainda está respondendo a uma mensagem.'],
  busy: [503, 'O Buddy está ocupado. Tente novamente em instantes.'],
  'rate-limited': [429, 'Aguarde antes de enviar outra mensagem.'],
  'history-cleared': [410, 'A resposta já foi processada e não está mais no histórico.'],
  cancelled: [409, 'A mensagem foi cancelada e não consumiu créditos.'],
  interrupted: [503, 'A mensagem foi interrompida e não consumiu créditos.'],
  'provider-error': [502, 'O Buddy não conseguiu responder. Nenhum crédito foi consumido.'],
  timeout: [504, 'O Buddy demorou mais que o esperado. Nenhum crédito foi consumido.'],
  'not-found': [404, 'Conta não encontrada.'],
  'invalid-user': [400, 'Informe uma conta válida.'],
  'invalid-access': [400, 'Informe um plano, um saldo e uma validade corretos.'],
  'access-changed': [409, 'O acesso ou o saldo mudou desde a consulta.'],
  'storage-error': [503, 'O histórico e o saldo estão temporariamente indisponíveis.']
};

const isPending = request => request.status === 'pending';
const hasAccess = (state, time) => state.plan === 'buddy' && (state.expiresAt === null || state.expiresAt > time);
const hasConsent = state => state.consent?.version === DISCLOSURE.version;
const available = state => state.credits - PRICE * state.requests.filter(isPending).length;
const fingerprint = question => createHash('sha256').update(question).digest('hex');
const findRequest = (state, id) => state.requests.find(request => request.id === id);
const finish = (request, status, time) => Object.assign(request, { status, settledAt: time });
const validUserId = uid => typeof uid === 'string' && uid.length > 0 && uid.length <= 64;
const accessVersion = state => state.accessVersion ?? 0;
const advanceAccessVersion = state => { state.accessVersion = accessVersion(state) + 1; };
const contextOf = history => history.slice(-3).flatMap(({ question, answer }) => [
  { role: 'user', text: question }, { role: 'assistant', text: answer }
]);

/**
 * Handler signatures match the API's existing route table. Use its session, JSON, body,
 * origin and admin checks. The injected answer function lets integration tests stay offline.
 */
export function createBuddyRoutes({
  dir, secret, json, readBody, readSession, requireAdmin, userById, audit, enabled = false,
  answer = answerBuddy, now = Date.now
}) {
  const store = createBuddyStore({ dir, secret, now });
  const inFlight = new Map();
  const requestBudget = createWindow({ max: 120, now });
  const chatBudget = createWindow({ max: 12, now });
  const adminBudget = createWindow({ max: 60, now });
  const limits = { questionChars: MAX_QUESTION_CHARS, history: MAX_HISTORY_EXCHANGES, requestsPerDay: MAX_DAILY_REQUESTS };

  const fail = (res, code, extra = {}, headers) => {
    const [status, error] = ERRORS[code];
    return json(res, status, { error, code, ...extra }, headers);
  };
  const throttled = (res, retryAfter) => fail(res, 'rate-limited', { retryAfter }, { 'Retry-After': String(retryAfter) });
  const authorized = (req, uid) => readSession(req)?.id === uid;

  function handle(fn, { admin = false, chat = false } = {}) {
    return async (req, res) => {
      const user = admin ? requireAdmin(req, res) : readSession(req);
      if (!user) return admin ? undefined : fail(res, 'not-signed-in');
      const wait = (admin ? adminBudget : chat ? chatBudget : requestBudget).take(user.id);
      if (wait) return throttled(res, wait);
      try { return await fn(req, res, user.id); }
      catch (error) {
        if (!(error instanceof BuddyStorageError)) throw error;
        console.error('Buddy storage', error.cause?.code || 'invalid record');
        return fail(res, 'storage-error');
      }
    };
  }

  function account(state) {
    return {
      enabled, plan: state.plan, access: hasAccess(state, now()), expiresAt: state.expiresAt,
      consent: hasConsent(state), credits: available(state), spentCredits: state.spentCredits, price: PRICE,
      history: state.history, limits, disclosure: DISCLOSURE
    };
  }

  function adminAccount(state) {
    // An absolute admin balance is the committed amount. A pending reply only changes what
    // is temporarily available to a user, and may still release that hold.
    const { plan, credits, expiresAt, spentCredits } = state;
    return { plan, credits, expiresAt, spentCredits, accessVersion: accessVersion(state) };
  }

  function cancelPending(uid, state) {
    const time = now();
    for (const request of state.requests.filter(isPending)) finish(request, 'cancelled', time);
    inFlight.get(uid)?.abort();
  }

  const routes = {
    'GET /api/buddy': handle((req, res, uid) => json(res, 200, account(store.read(uid)))),

    'POST /api/buddy/consent': handle(async (req, res, uid) => {
      const { accepted, version } = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (typeof accepted !== 'boolean') return fail(res, 'invalid-consent');
      if (accepted && version !== DISCLOSURE.version) return fail(res, 'consent-changed', { disclosure: DISCLOSURE });
      if (accepted && !enabled) return fail(res, 'buddy-off');
      const state = store.read(uid);
      if (!accepted) cancelPending(uid, state);
      state.consent = accepted ? { version, acceptedAt: now() } : null;
      store.write(uid, state);
      return json(res, 200, account(state));
    }),

    'DELETE /api/buddy/history': handle((req, res, uid) => {
      const state = store.read(uid);
      cancelPending(uid, state);
      state.history = [];
      store.write(uid, state);
      return json(res, 200, account(state));
    }),

    'POST /api/buddy/chat': handle(async (req, res, uid) => {
      if (!enabled) return fail(res, 'buddy-off');
      const body = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      const requestId = body.requestId;
      const match = typeof requestId === 'string' && ID.exec(requestId);
      const question = typeof body.question === 'string' && body.question.length <= MAX_QUESTION_CHARS && body.question.trim();
      if (!match || !question) return fail(res, 'invalid-request');
      const time = now();
      const issuedAt = Number(match[1]);
      const validUntil = issuedAt + REQUEST_AGE_MS;
      if (time >= validUntil || issuedAt > time + MAX_CLOCK_AHEAD_MS) return fail(res, 'stale-request');

      const state = store.read(uid);
      const hash = fingerprint(question);
      const old = findRequest(state, requestId);
      if (old) {
        if (old.hash !== hash) return fail(res, 'request-conflict');
        if (old.status !== 'done') return fail(res, old.status);
        const message = state.history.find(item => item.requestId === requestId);
        if (!message) return fail(res, 'history-cleared');
        return json(res, 200, { message, credits: available(state), replayed: true });
      }

      if (!hasAccess(state, time)) return fail(res, 'plan-required');
      if (!hasConsent(state)) return fail(res, 'consent-required');
      if (inFlight.has(uid) || state.requests.some(isPending)) return fail(res, 'pending');
      if (available(state) < PRICE) return fail(res, 'insufficient-credits', { credits: available(state), price: PRICE });
      const daily = state.requests.filter(request => request.createdAt + REQUEST_AGE_MS > time);
      if (daily.length >= MAX_DAILY_REQUESTS) return throttled(res, Math.ceil((daily[0].createdAt + REQUEST_AGE_MS - time) / 1000));
      if (inFlight.size >= MAX_ACTIVE_REQUESTS) return fail(res, 'busy');

      state.requests.push({ id: requestId, hash, createdAt: time, validUntil, status: 'pending' });
      store.write(uid, state);
      const controller = new AbortController();
      inFlight.set(uid, controller);
      let timer;
      let result;
      try {
        const stopped = new Promise(resolve => {
          controller.signal.addEventListener('abort', () => resolve({ code: controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled' }), { once: true });
          timer = setTimeout(() => controller.abort('timeout'), TIMEOUT_MS);
        });
        const provided = answer({ question, conversation: contextOf(state.history) }, { signal: controller.signal });
        result = await Promise.race([provided, stopped]);
      } catch {
        result = { code: 'provider-error' };
      } finally {
        clearTimeout(timer);
        inFlight.delete(uid);
      }

      const current = store.read(uid);
      const request = findRequest(current, requestId);
      if (!request || !isPending(request)) return fail(res, request?.status === 'interrupted' ? 'interrupted' : 'cancelled');
      const validSession = authorized(req, uid);
      if (!validSession || !hasAccess(current, now()) || !hasConsent(current)) {
        finish(request, 'cancelled', now());
        store.write(uid, current);
        return fail(res, validSession ? 'cancelled' : 'not-signed-in');
      }
      if (!result?.ok) {
        const code = result?.code === 'timeout' ? 'timeout' : result?.code === 'cancelled' ? 'cancelled' : 'provider-error';
        finish(request, code, now());
        store.write(uid, current);
        return fail(res, code, { credits: available(current) });
      }

      const message = { requestId, question, answer: result.answer, sources: result.sources, createdAt: time };
      finish(request, 'done', now());
      current.credits -= PRICE;
      current.spentCredits += PRICE;
      advanceAccessVersion(current);
      current.history = [...current.history, message].slice(-MAX_HISTORY_EXCHANGES);
      store.write(uid, current);
      return json(res, 200, { message, credits: available(current), replayed: false });
    }, { chat: true }),

    'GET /api/admin/buddy/access': handle((req, res) => {
      const userId = new URL(req.url, 'http://localhost').searchParams.get('userId');
      if (!validUserId(userId)) return fail(res, 'invalid-user');
      if (!userById(userId)) return fail(res, 'not-found');
      return json(res, 200, adminAccount(store.read(userId)));
    }, { admin: true }),

    'POST /api/admin/buddy/access': handle(async (req, res, adminId) => {
      const { userId, plan, credits, expiresAt = null, expectedSpentCredits, expectedAccessVersion } = await readBody(req);
      const admin = requireAdmin(req, res);
      if (admin?.id !== adminId) return;
      if (!validUserId(userId)) return fail(res, 'invalid-user');
      if (!PLANS.has(plan) || !Number.isSafeInteger(credits) || credits < 0 || credits > MAX_CREDITS ||
          (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > MAX_EXPIRES_AT)) ||
          (expectedAccessVersion !== undefined && (!Number.isSafeInteger(expectedAccessVersion) || expectedAccessVersion < 0))) {
        return fail(res, 'invalid-access');
      }
      const target = userById(userId);
      if (!target) return fail(res, 'not-found');

      const state = store.read(userId);
      if (expectedAccessVersion !== undefined && expectedAccessVersion !== accessVersion(state)) {
        return fail(res, 'access-changed', adminAccount(state));
      }
      if (expectedSpentCredits !== undefined && expectedSpentCredits !== state.spentCredits) {
        return json(res, 409, { code: 'balance-changed', error: 'O saldo mudou desde a consulta.', spentCredits: state.spentCredits });
      }
      // Access may be revoked immediately. A top-up waits for an in-flight debit to settle.
      if (plan === 'none' || (expiresAt !== null && expiresAt <= now())) cancelPending(userId, state);
      else if (state.requests.some(isPending)) return fail(res, 'pending');
      Object.assign(state, { plan, credits, expiresAt });
      advanceAccessVersion(state);
      store.write(userId, state);
      audit?.(req, 'admin.buddy.access', { user: admin, target });
      return json(res, 200, adminAccount(state));
    }, { admin: true })
  };

  return {
    routes,
    removeUser(uid) {
      inFlight.get(uid)?.abort();
      store.removeUser(uid);
    }
  };
}
