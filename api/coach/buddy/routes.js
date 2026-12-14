import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import { createWindow } from '../../rate-limit.js';
import { answerBuddy, MAX_QUESTION_CHARS, PROGRESS_ANALYSIS_QUESTION } from './index.js';
import { progressAnalysisFacts } from '../core/progress-analysis.js';
import { validProgressDay, validProgressZone } from '../core/progress-periods.js';
import { summarizeTrainingProgress } from './progress.js';
import { BuddyStorageError, createBuddyStore, REQUEST_AGE_MS, RESERVATION_MS } from './store.js';
import { createSponsorStore } from './sponsor-store.js';
import { createBuddyFriends, groupCycle } from './friends-store.js';
import { createSharedTopupStore } from './shared-topups.js';
import { activityEntry, finishActivity, isBuddyRating, presentHistory, presentMessage, projectActivity, recordProviderActivity, startActivity } from './activity.js';
import { creditWallet, projectCreditAudit, recordLocalDebit, settleCreditRequest, startCreditAudit } from './credit-audit.js';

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
const FUNDING_ORDER = ['individual', 'trainer', 'group'];
const MAX_GROUP_MEMBERS = 50;
const DISCLOSURE = {
  version: 1,
  provider: 'OpenAI',
  text: 'Ao continuar, você permite que o BudBoost envie à OpenAI a pergunta e até seis mensagens recentes deste chat para elaborar uma resposta. Até 50 trocas recentes ficam na sua conta. Você pode apagar o histórico ou revogar a permissão a qualquer momento. Evite incluir dados pessoais ou informações de saúde sensíveis.'
};
const PROGRESS_DISCLOSURE = {
  version: 1,
  provider: DISCLOSURE.provider,
  text: 'Se você ativar, o BudBoost pode enviar à OpenAI a contagem de treinos registrados na semana e a meta numérica da sua rotação ativa, quando definida. O resumo vem da sua conta sincronizada. Você pode desativar o uso do progresso a qualquer momento e seguir conversando. As respostas anteriores ficam no histórico até você apagar.'
};
const PROGRESS_REPORT_DISCLOSURE = {
  version: 1,
  provider: DISCLOSURE.provider,
  text: 'Nesta análise, o BudBoost envia à OpenAI o período escolhido, o total de dias com treino, o número de sessões, os minutos registrados e a comparação de sessões em intervalos equivalentes, quando disponível. A confirmação vale só para esta análise. A resposta e os totais usados ficam no seu histórico do Buddy, que você pode apagar quando quiser.'
};
const REPORT_FIELDS = new Set(['period', 'start', 'timeZone', 'accepted', 'version']);

const ERRORS = {
  'not-signed-in': [401, 'Entre para usar o Buddy.'],
  'buddy-off': [503, 'O Buddy está indisponível nesta instância.'],
  'invalid-request': [400, 'Envie uma pergunta válida e um identificador de mensagem válido.'],
  'invalid-feedback': [400, 'Informe uma resposta e uma avaliação válidas.'],
  'feedback-unavailable': [404, 'Esta resposta não está disponível para avaliação.'],
  'stale-request': [400, 'O identificador da mensagem expirou ou o relógio do aparelho está adiantado.'],
  'invalid-consent': [400, 'Informe se você aceita enviar mensagens ao provedor.'],
  'consent-changed': [409, 'Leia o aviso atualizado antes de aceitar.'],
  'consent-required': [403, 'Autorize o envio ao provedor antes de conversar com o Buddy.'],
  'invalid-personalization': [400, 'Informe se você aceita enviar seu progresso ao provedor.'],
  'personalization-changed': [409, 'Leia o aviso atualizado antes de autorizar o uso do progresso.'],
  'invalid-progress-report': [400, 'Escolha um período válido para analisar o progresso.'],
  'progress-report-consent-required': [403, 'Confirme o envio do resumo antes de pedir a análise.'],
  'progress-report-consent-changed': [409, 'Leia o aviso atualizado antes de confirmar a análise.'],
  'progress-report-plan-required': [403, 'Seu plano atual precisa incluir as análises de progresso.'],
  'progress-report-unavailable': [409, 'O período está indisponível ou ainda não tem treinos registrados.'],
  'plan-required': [403, 'Seu plano atual precisa incluir acesso ao Buddy.'],
  'funding-changed': [409, 'A origem dos créditos mudou. Atualize a conversa antes de enviar.'],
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
  'personal-cycle-required': [403, 'Um ciclo Personal ativo com créditos do Buddy é necessário.'],
  'invalid-allocations': [400, 'Informe cotas válidas para os alunos com vínculo ativo.'],
  'allocations-changed': [409, 'O saldo ou a lista de alunos mudou desde a consulta.'],
  'allocation-below-use': [409, 'Uma cota ficou abaixo dos créditos usados ou reservados.'],
  'allocation-over-budget': [409, 'As cotas ultrapassam o saldo do ciclo.'],
  'invalid-group': [400, 'Informe o saldo, a validade e as contas ativas do grupo.'],
  'group-changed': [409, 'O grupo mudou desde a consulta.'],
  'group-not-found': [404, 'O grupo não está disponível.'],
  'group-member-assigned': [409, 'Uma das contas selecionadas já participa de outro grupo ativo.'],
  'group-below-use': [409, 'O limite ficou abaixo dos créditos usados ou reservados.'],
  'group-billing-active': [409, 'A assinatura vinculada gerencia o saldo, a validade e o encerramento deste ciclo.'],
  'group-cycle-required': [403, 'Você precisa ser titular de um grupo ativo para definir as cotas.'],
  'group-topups-active': [409, 'O grupo tem saldo de recarga ou uma compra em andamento.'],
  'storage-error': [503, 'O histórico e o saldo estão temporariamente indisponíveis.']
};

const isPending = request => request.status === 'pending';
const hasAccess = (state, time) => state.plan === 'buddy' && (state.expiresAt === null || state.expiresAt > time);
const hasConsent = state => state.consent?.version === DISCLOSURE.version;
const hasProgressConsent = state => hasConsent(state) && state.trainingConsent?.version === PROGRESS_DISCLOSURE.version;
const topupOf = (state, orderId) => state.topups?.find(lot => lot.orderId === orderId);
const remainingLot = lot => lot?.active ? Math.max(0, lot.credits - lot.spent - (lot.refundedCredits ?? 0)) : 0;
const usableLot = lot => remainingLot(lot) >= PRICE;
function personalBalance(state, includeManual = true) {
  const pending = state.requests.filter(request => isPending(request) && !request.sponsor);
  const included = includeManual ? state.credits - PRICE * pending.filter(request => !request.topupId).length : 0;
  let extra = 0, nextLot;
  for (const lot of state.topups || []) {
    const available = remainingLot(lot);
    if (available < PRICE) continue;
    const reserved = PRICE * pending.filter(request => request.topupId === lot.orderId).length;
    const remaining = Math.max(0, available - reserved);
    extra += remaining;
    if (remaining >= PRICE) nextLot ??= lot;
  }
  return { included, extra, nextLot };
}
const fingerprint = question => createHash('sha256').update(question).digest('hex');
const findRequest = (state, id) => state.requests.find(request => request.id === id);
const validUserId = uid => typeof uid === 'string' && uid.length > 0 && uid.length <= 64;
const validCredits = credits => Number.isSafeInteger(credits) && credits >= 0 && credits <= MAX_CREDITS;
const accessVersion = state => state.accessVersion ?? 0;
const advanceAccessVersion = state => { state.accessVersion = accessVersion(state) + 1; };
// A past answer may repeat workout totals. Keep it readable in history without sending it again.
const contextOf = history => history.slice(-3).filter(item => item.usedTrainingProgress !== true && !item.progressReport).flatMap(({ question, answer }) => [
  { role: 'user', text: question }, { role: 'assistant', text: answer }
]);

function progressSelection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(field => !REPORT_FIELDS.has(field))) return null;
  const { period, start, timeZone, version } = value;
  if ((period !== 'week' && period !== 'month') || !validProgressDay(start) || !validProgressZone(timeZone) ||
      !Number.isSafeInteger(version) || version < 1) return null;
  return { period, start, timeZone, version };
}

/**
 * Handler signatures match the API's existing route table. Use its session, JSON, body,
 * origin and admin checks. The injected answer function lets integration tests stay offline.
 */
export function createBuddyRoutes({
  dir, secret, json, readBody, readSession, requireAdmin, userById, audit, enabled = false,
  memberCycle = () => null, ownerCycle = () => null, personalMembers = () => [], topupsOffered = () => false,
  topupSourcesOffered, topupReviewPending = () => false, topupOrderAvailable = () => false,
  sharedTopupConsumer = () => true, sharedTopupGroupLocked = () => false,
  readTrainingState, paidIndividualCycle = () => null, paidGroupCycle = () => null, paidGroupLocked = () => false,
  progressAnalysisAllowed = () => true, answer = answerBuddy, now = Date.now, priceProviderUsage = () => null
}) {
  const store = createBuddyStore({ dir, secret, now });
  const sharedLedger = type => createSponsorStore({ dir: path.join(dir, type), secret, now,
    readReceipt: uid => store.readPersisted(uid).sponsorReceipt });
  const sponsors = sharedLedger('personal');
  const friendCredits = sharedLedger('friend-credits');
  const recurringCredits = sharedLedger('individual-subscriptions');
  const sharedTopups = createSharedTopupStore({ dir: path.join(dir, 'shared-topups'), secret, now,
    readReceipt: uid => store.readPersisted(uid).sponsorReceipt });
  const trainerScope = uid => ({ source: 'trainer', scopeId: uid, ownerId: uid });
  const groupScope = group => ({ source: 'group', scopeId: group.id, ownerId: group.ownerUid });
  const activeAccount = uid => {
    const user = userById(uid);
    return !!user && !user.disabled;
  };
  const canUseExtra = uid => activeAccount(uid) && sharedTopupConsumer(uid) === true;
  const canUseScope = (scope, uid) => activeAccount(scope.ownerId) && canUseExtra(uid);
  const friends = createBuddyFriends({ dir, secret, now, ownerExists: uid => !!userById(uid), paidCycle: paidGroupCycle, paidGroupLocked,
    sharedTopupLocked: group => sharedTopupGroupLocked(group.ownerUid, group.id) || sharedTopups.summary(groupScope(group)).locked });
  const ledgerOf = cycle => cycle.extra ? sharedTopups :
    cycle.kind === 'group' ? friendCredits : cycle.kind === 'subscription' ? recurringCredits : sponsors;
  const inFlight = new Map();
  const requestBudget = createWindow({ max: 120, now });
  const chatBudget = createWindow({ max: 12, now });
  const adminBudget = createWindow({ max: 60, now });
  const supportsProgress = typeof readTrainingState === 'function';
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

  function linksOf(ownerId) {
    return new Map(personalMembers(ownerId).filter(({ uid }) => activeAccount(uid))
      .map(({ uid, grantId }) => [uid, grantId]));
  }

  const groupLinks = group => new Map((group?.members || [])
    .filter(({ uid }) => uid !== group.ownerUid && activeAccount(uid)).map(({ uid, id }) => [uid, id]));

  function extraFor(cycle) {
    const scope = cycle.kind === 'group'
      ? { source: 'group', scopeId: cycle.scopeId, ownerId: cycle.ownerUid }
      : trainerScope(cycle.ownerId);
    return { scope, ...sharedTopups.summary(scope, cycle), eligible: uid => cycle.expiresAt > now() && canUseScope(scope, uid) };
  }

  const cycleOf = (uid, source) => source === 'trainer' ? memberCycle(uid) : friends.memberCycle(uid);

  function individualCycle(uid) {
    const paid = paidIndividualCycle(uid);
    return paid && { ...paid, ownerId: paid.billingId, kind: 'subscription' };
  }

  function fundingFor(uid, state, source, time) {
    if (source === 'individual') {
      const manual = hasAccess(state, time);
      let recurring;
      let monthlyCredits = 0;
      try {
        recurring = individualCycle(uid);
        if (recurring) monthlyCredits = recurringCredits.memberBalance(recurring, uid);
      } catch (error) {
        if (!manual || !(error instanceof BuddyStorageError)) throw error;
        recurring = null;
      }
      if (!manual && !recurring) return null;
      const balance = personalBalance(state, manual);
      return { source, balance, recurring, monthlyCredits, credits: monthlyCredits + balance.included + balance.extra,
        expiresAt: manual && state.expiresAt === null ? null : Math.max((manual && state.expiresAt) || 0, recurring?.expiresAt || 0) };
    }
    const cycle = cycleOf(uid, source);
    if (!cycle) return null;
    const links = source === 'trainer' ? linksOf(cycle.ownerId) : groupLinks(friends.groupOf(cycle.ownerUid));
    const extra = extraFor(cycle);
    return { source, cycle, links, extra, ...ledgerOf(cycle).memberBalances(cycle, uid, links, extra) };
  }

  function funding(uid, state, time = now()) {
    // Existing clients always see the first option as their default, even when another has credits.
    const options = [];
    const unavailable = new Map();
    for (const source of FUNDING_ORDER) {
      try {
        const choice = fundingFor(uid, state, source, time);
        if (choice) options.push(choice);
      } catch (error) {
        if (!(error instanceof BuddyStorageError)) throw error;
        unavailable.set(source, error);
      }
    }
    if (!options.length && unavailable.size) throw unavailable.values().next().value;
    const balance = personalBalance(state);
    return { ...(options[0] || { source: null, credits: balance.included }), options, unavailable };
  }

  function settleReceipt(uid, state) {
    const receipt = state.sponsorReceipt;
    if (receipt) ledgerOf(receipt).settle(receipt, uid, receipt.requestId, true);
  }

  const fundingKey = (uid, cycle) => createHmac('sha256', secret)
    .update(JSON.stringify(cycle.kind === 'group'
      ? ['buddy-friends-funding', uid, cycle.ownerId, cycle.startsAt, cycle.membershipId]
      : ['buddy-funding', uid, cycle.ownerId, cycle.startsAt, ...(cycle.grantId ? [cycle.grantId] : [])])).digest('base64url');

  const fundingOption = (uid, choice, state) => ({ source: choice.source, credits: choice.credits,
    expiresAt: choice.source === 'individual' ? choice.expiresAt : choice.cycle?.expiresAt ?? state.expiresAt,
    ...(choice.cycle ? { fundingKey: fundingKey(uid, choice.cycle) } : {}),
    ...(choice.extra?.hasLots && choice.extra.eligible(uid) ? { monthlyCredits: choice.monthlyCredits, extraCredits: choice.extraCredits } : {}) });

  function purchaseOptions(req, uid) {
    const result = { sources: [], reviewPending: false, orderAvailable: false };
    try {
      result.reviewPending = topupReviewPending(req, uid);
      result.orderAvailable = topupOrderAvailable(req, uid);
      if (enabled) {
        const offered = topupSourcesOffered ? topupSourcesOffered(req, uid) : topupsOffered(req, uid) ? ['individual'] : [];
        result.sources = FUNDING_ORDER.filter(source => offered.includes(source));
      }
    } catch {
      // Checkout rechecks eligibility in billing. Its availability cannot hide an existing balance.
      console.error('Buddy top-up offers unavailable');
    }
    return result;
  }

  function account(req, uid, state) {
    const { source, cycle, credits, balance, options, unavailable, expiresAt } = funding(uid, state);
    const { sources: topupSources, reviewPending, orderAvailable } = purchaseOptions(req, uid);
    const canBuy = source === 'individual' && topupSources.includes('individual');
    return {
      enabled, plan: source === 'individual' ? 'buddy' : state.plan, access: source !== null,
      expiresAt: source === 'individual' ? expiresAt : cycle?.expiresAt ?? state.expiresAt,
      consent: hasConsent(state), credits, spentCredits: state.spentCredits, price: PRICE,
      ...(cycle ? { funding: source, fundingKey: fundingKey(uid, cycle) } : {}),
      fundingOptions: options.map(choice => fundingOption(uid, choice, state)),
      ...(!unavailable.has('group') && friends.active(friends.groupOf(uid)) ? { friendGroupOwner: true } : {}),
      ...(canBuy || state.topups?.length > 0 ? { topups: { available: (balance || personalBalance(state)).extra, canBuy } } : {}),
      ...(topupSourcesOffered && topupSources.length ? { topupSources } : {}),
      ...(reviewPending ? { topupReviewPending: true } : {}),
      ...(orderAvailable ? { topupOrderAvailable: true } : {}),
      ...(supportsProgress ? { personalization: { enabled: hasProgressConsent(state), disclosure: PROGRESS_DISCLOSURE } } : {}),
      ...(supportsProgress && progressAnalysisAllowed(uid) === true
        ? { progressAnalysis: { disclosure: PROGRESS_REPORT_DISCLOSURE } } : {}),
      history: presentHistory(state, now()), limits, disclosure: DISCLOSURE
    };
  }

  function adminAccount(state) {
    // An absolute admin balance is the committed amount. A pending reply only changes what
    // is temporarily available to a user, and may still release that hold.
    const { plan, credits, expiresAt, spentCredits } = state;
    return { plan, credits, expiresAt, spentCredits, accessVersion: accessVersion(state) };
  }

  function allocationAccount(cycle, { students, ...snapshot }, links, extra) {
    const revision = createHmac('sha256', secret).update(JSON.stringify([
      'buddy-allocations', cycle.ownerId, cycle.startsAt, cycle.buddyCredits, cycle.expiresAt, cycle.scopeId, cycle.ownerIsMember,
      snapshot.revision, extra.revision, extra.eligible(cycle.ownerUid || cycle.ownerId),
      [...links].sort(([a], [b]) => a.localeCompare(b)).map(([uid, id]) => [uid, id, extra.eligible(uid)])
    ])).digest('base64url');
    return {
      ...snapshot, revision,
      [cycle.kind === 'group' ? 'members' : 'students']: students.map(
        ({ uid, ...numbers }) => ({ userId: uid, name: userById(uid)?.name || '', ...numbers }))
    };
  }

  function groupAccount(group) {
    if (!group) return null;
    const cycle = friends.currentCycle(group);
    const status = group.closed ? 'closed' : cycle ? 'active' : 'expired';
    const balance = friendCredits.balance(cycle || groupCycle(group));
    const extra = sharedTopups.summary(groupScope(group));
    return { ...balance, status, revision: group.revision, ownerId: group.ownerUid,
      ...(extra.hasLots && canUseExtra(group.ownerUid) ? { monthlyCredits: cycle ? balance.available : 0, extraCredits: extra.available } : {}),
      memberIds: group.members.map(member => member.uid) };
  }

  function ownerGroupAccount(group) {
    if (!friends.active(group)) return null;
    const { memberIds, ...summary } = groupAccount(group);
    return { ...summary, members: memberIds.map(userId => ({ userId, name: userById(userId)?.name || '' })) };
  }

  function replyBalance(uid, state, source) {
    const funds = funding(uid, state);
    return { credits: funds.options.find(option => option.source === source)?.credits ?? funds.credits,
      fundingOptions: funds.options.map(choice => fundingOption(uid, choice, state)) };
  }

  function cancelPending(state, matches = isPending) {
    const time = now();
    const pending = state.requests.filter(matches);
    for (const request of pending) settleCreditRequest(state, request, 'cancelled', time);
    return pending.length > 0;
  }

  function providerMeter(uid, requestId) {
    let provider;
    function record(state, settledAt) {
      return !!userById(uid) && recordProviderActivity(state, requestId, provider, settledAt);
    }
    function persist(settledAt) {
      if (!userById(uid)) return;
      try {
        const state = store.readPersisted(uid);
        if (record(state, settledAt)) store.write(uid, state);
      } catch (error) {
        if (!(error instanceof BuddyStorageError)) throw error;
        // The final request commit can recover readings that did not make it to disk.
      }
    }
    return {
      record,
      persist,
      onDispatch() {
        if (provider) return;
        provider = { dispatchedAt: now() };
        persist();
      },
      onUsage(observation) {
        if (!provider || provider.usage || !observation) return;
        const { model, serviceTier, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } = observation;
        const usage = { model, serviceTier, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens };
        provider = { ...provider, usage: { ...usage, observedAt: now() } };
        try {
          const price = priceProviderUsage(usage, provider.dispatchedAt);
          if (price && typeof price.version === 'string' && Number.isSafeInteger(price.costNanoUsd) && price.costNanoUsd >= 0) {
            provider.price = { version: price.version, costNanoUsd: price.costNanoUsd };
          }
        } catch { /* Missing pricing must not prevent a reply or discard observed usage. */ }
        persist();
      },
    };
  }

  function allocationRoute(source, update = false) {
    return handle(async (req, res, uid) => {
      const body = update ? await readBody(req) : null;
      if (update && !authorized(req, uid)) return fail(res, 'not-signed-in');
      const group = source === 'group' ? friends.groupOf(uid) : null;
      const cycle = source === 'group' ? friends.currentCycle(group) : ownerCycle(uid);
      if (!cycle) return fail(res, source === 'group' ? 'group-cycle-required' : 'personal-cycle-required');
      const links = source === 'group' ? groupLinks(group) : linksOf(uid);
      const ledger = ledgerOf(cycle);
      const extra = extraFor(cycle);
      const snapshot = ledger.allocations(cycle, links, extra);
      const account = allocationAccount(cycle, snapshot, links, extra);
      if (!update) return json(res, 200, account);
      const { revision, allocations } = body || {};
      if (typeof revision !== 'string' || !Array.isArray(allocations) || allocations.length > links.size) {
        return fail(res, 'invalid-allocations');
      }
      if (revision !== account.revision) return fail(res, 'allocations-changed', { current: account });
      const updates = new Map();
      for (const row of allocations) {
        const { userId, limit } = row || {};
        if (!links.has(userId) || updates.has(userId) || !validCredits(limit)) return fail(res, 'invalid-allocations');
        updates.set(userId, limit);
      }
      const result = ledger.setAllocations(cycle, links, snapshot.revision, updates, extra);
      const current = allocationAccount(cycle, result.current, links, extra);
      if (result.code) return fail(res, result.code, { current });
      return json(res, 200, current);
    });
  }

  const routes = {
    'GET /api/buddy': handle((req, res, uid) => json(res, 200, account(req, uid, store.read(uid)))),

    'GET /api/buddy/personal-credits': handle((req, res, uid) => {
      const cycle = ownerCycle(uid);
      return json(res, 200, { credits: cycle ? sponsors.balance(cycle, extraFor(cycle)) : null });
    }),

    'GET /api/buddy/personal-credits/allocations': allocationRoute('trainer'),
    'PUT /api/buddy/personal-credits/allocations': allocationRoute('trainer', true),
    'GET /api/buddy/friends/allocations': allocationRoute('group'),
    'PUT /api/buddy/friends/allocations': allocationRoute('group', true),

    'POST /api/buddy/friends/leave': handle(async (req, res, uid) => {
      const { fundingKey: key } = await readBody(req) || {};
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      const state = store.read(uid);
      const membership = friends.memberCycle(uid);
      if (!membership) return json(res, 200, account(req, uid, state));
      if (key !== fundingKey(uid, membership)) return fail(res, 'funding-changed');
      friends.leave(uid);
      const cancelled = cancelPending(state, request => isPending(request) && request.sponsor?.membershipId === membership.membershipId);
      if (cancelled) {
        store.write(uid, state);
        inFlight.get(uid)?.abort();
      }
      return json(res, 200, account(req, uid, state));
    }),

    'GET /api/buddy/friends': handle((req, res, uid) => json(res, 200, { group: ownerGroupAccount(friends.groupOf(uid)) })),

    'DELETE /api/buddy/friends/members': handle(async (req, res, uid) => {
      const { memberId, revision } = await readBody(req) || {};
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (!validUserId(memberId) || typeof revision !== 'string' || revision.length > 64) return fail(res, 'invalid-group');
      const result = friends.removeMember(uid, memberId, revision);
      const group = ownerGroupAccount(result.current);
      if (result.code) return fail(res, result.code, { group });
      return json(res, 200, { group });
    }),

    'POST /api/buddy/consent': handle(async (req, res, uid) => {
      const { accepted, version } = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (typeof accepted !== 'boolean') return fail(res, 'invalid-consent');
      if (accepted && version !== DISCLOSURE.version) return fail(res, 'consent-changed', { disclosure: DISCLOSURE });
      if (accepted && !enabled) return fail(res, 'buddy-off');
      const state = store.read(uid);
      if (!accepted) {
        cancelPending(state);
        delete state.trainingConsent;
      }
      state.consent = accepted ? { version, acceptedAt: now() } : null;
      store.write(uid, state);
      if (!accepted) inFlight.get(uid)?.abort();
      return json(res, 200, account(req, uid, state));
    }),

    'POST /api/buddy/personalization': handle(async (req, res, uid) => {
      const { accepted, version } = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (typeof accepted !== 'boolean') return fail(res, 'invalid-personalization');
      const state = store.read(uid);
      let cancelled = false;
      if (accepted) {
        if (!enabled || !supportsProgress) return fail(res, 'buddy-off');
        if (!hasConsent(state)) return fail(res, 'consent-required');
        if (!funding(uid, state).source) return fail(res, 'plan-required');
        if (version !== PROGRESS_DISCLOSURE.version) {
          return fail(res, 'personalization-changed', { disclosure: PROGRESS_DISCLOSURE });
        }
        state.trainingConsent = { version, acceptedAt: now() };
      } else {
        delete state.trainingConsent;
        cancelled = cancelPending(state, request => isPending(request) && request.usedTrainingProgress === true);
      }
      store.write(uid, state);
      if (cancelled) inFlight.get(uid)?.abort();
      return json(res, 200, account(req, uid, state));
    }),

    'DELETE /api/buddy/history': handle((req, res, uid) => {
      const state = store.read(uid);
      cancelPending(state);
      state.history = [];
      delete state.activity;
      store.write(uid, state);
      inFlight.get(uid)?.abort();
      return json(res, 200, account(req, uid, state));
    }),

    'PUT /api/buddy/feedback': handle(async (req, res, uid) => {
      const body = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
          typeof body.requestId !== 'string' || !ID.test(body.requestId) || !(body.rating === null || isBuddyRating(body.rating))) {
        return fail(res, 'invalid-feedback');
      }
      const { requestId, rating } = body;
      const state = store.readPersisted(uid);
      const entry = activityEntry(state, requestId, now());
      if (!entry || !state.history.some(message => message.requestId === requestId)) return fail(res, 'feedback-unavailable');
      if ((entry.rating ?? null) !== rating) {
        if (rating === null) delete entry.rating;
        else entry.rating = rating;
        store.write(uid, state);
      }
      return json(res, 200, { requestId, rating });
    }),

    'POST /api/buddy/chat': handle(async (req, res, uid) => {
      if (!enabled) return fail(res, 'buddy-off');
      const body = await readBody(req);
      if (!authorized(req, uid)) return fail(res, 'not-signed-in');
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 'invalid-request');
      const requestId = body.requestId;
      const match = typeof requestId === 'string' && ID.exec(requestId);
      const isAnalysis = Object.hasOwn(body, 'progressReport');
      const selection = isAnalysis ? progressSelection(body.progressReport) : null;
      if (isAnalysis && (!selection || Object.hasOwn(body, 'question'))) return fail(res, 'invalid-progress-report');
      if (isAnalysis && body.progressReport.accepted !== true) return fail(res, 'progress-report-consent-required');
      const question = isAnalysis ? PROGRESS_ANALYSIS_QUESTION :
        typeof body.question === 'string' && body.question.length <= MAX_QUESTION_CHARS && body.question.trim();
      if (!match || !question) return fail(res, 'invalid-request');
      const time = now();
      const issuedAt = Number(match[1]);
      const validUntil = issuedAt + REQUEST_AGE_MS;
      if (time >= validUntil || issuedAt > time + MAX_CLOCK_AHEAD_MS) return fail(res, 'stale-request');

      const state = store.read(uid);
      settleReceipt(uid, state);
      // Legacy chat replays still use the question digest. Reports bind the exact selected period
      // and disclosure version, independent of a later edit to the training history.
      const hash = selection ? 'progress-report:' + fingerprint(JSON.stringify(selection)) : fingerprint(question);
      const old = findRequest(state, requestId);
      if (old) {
        if (old.hash !== hash) return fail(res, 'request-conflict');
        if (old.status !== 'done') return fail(res, old.status);
        const message = state.history.find(item => item.requestId === requestId);
        if (!message) return fail(res, 'history-cleared');
        const source = old.sponsor?.kind === 'group' ? 'group' : old.sponsor && old.sponsor.kind !== 'subscription' ? 'trainer' : 'individual';
        return json(res, 200, { message: presentMessage(message, activityEntry(state, requestId, time)),
          ...replyBalance(uid, state, source), replayed: true });
      }

      if (selection && progressAnalysisAllowed(uid) !== true) return fail(res, 'progress-report-plan-required');
      const funds = funding(uid, state, time);
      if (!funds.source) return fail(res, 'plan-required');
      if (funds.unavailable.has(body.funding)) throw funds.unavailable.get(body.funding);
      if (body.funding === undefined) {
        const earlierSource = FUNDING_ORDER.slice(0, FUNDING_ORDER.indexOf(funds.source)).find(source => funds.unavailable.has(source));
        if (earlierSource) throw funds.unavailable.get(earlierSource);
      }
      const choice = body.funding === undefined ? funds : funds.options.find(option => option.source === body.funding);
      if (!choice) return fail(res, 'funding-changed');
      const { source, credits, balance, links, extra } = choice;
      if (choice.cycle && body.fundingKey !== fundingKey(uid, choice.cycle)) return fail(res, 'funding-changed');
      const cycle = choice.cycle || (choice.monthlyCredits >= PRICE ? choice.recurring : null);
      if (!hasConsent(state)) return fail(res, 'consent-required');
      if (selection && selection.version !== PROGRESS_REPORT_DISCLOSURE.version) {
        return fail(res, 'progress-report-consent-changed', { disclosure: PROGRESS_REPORT_DISCLOSURE });
      }
      if (inFlight.has(uid) || state.requests.some(isPending)) return fail(res, 'pending');
      if (credits < PRICE) return fail(res, 'insufficient-credits', { credits, price: PRICE });
      const daily = state.requests.filter(request => request.createdAt + REQUEST_AGE_MS > time);
      if (daily.length >= MAX_DAILY_REQUESTS) return throttled(res, Math.ceil((daily[0].createdAt + REQUEST_AGE_MS - time) / 1000));
      if (inFlight.size >= MAX_ACTIVE_REQUESTS) return fail(res, 'busy');

      const progressReport = selection && supportsProgress
        ? progressAnalysisFacts(readTrainingState(uid), { ...selection, at: time }) : null;
      if (selection && !progressReport) return fail(res, 'progress-report-unavailable');
      const trainingProgress = !selection && supportsProgress && hasProgressConsent(state)
        ? summarizeTrainingProgress(readTrainingState(uid), time) : null;
      const progressFlag = trainingProgress ? { usedTrainingProgress: true } : {};
      const sponsor = cycle ? { ownerId: cycle.ownerId, startsAt: cycle.startsAt,
        ...(cycle.grantId ? { grantId: cycle.grantId } : {}),
        ...(cycle.kind ? { kind: cycle.kind } : {}), ...(cycle.membershipId ? { membershipId: cycle.membershipId } : {}) } : null;
      if (sponsor && extra && choice.monthlyCredits < PRICE) {
        sponsor.extra = { scope: extra.scope, orderId: extra.nextOrderId };
      }
      const topupId = !sponsor && balance && balance.included < PRICE ? balance.nextLot?.orderId : null;
      const ledger = sponsor && ledgerOf(sponsor);
      const reserved = !sponsor || (sponsor.extra ? ledger.reserve(sponsor, uid, requestId, true)
        : ledger.reserve(cycle, uid, requestId, links, extra, true));
      if (!reserved) return fail(res, 'insufficient-credits', { credits: 0, price: PRICE });
      const accepted = { id: requestId, hash, createdAt: time, validUntil, status: 'pending',
        ...progressFlag, ...(sponsor ? { sponsor } : {}), ...(topupId ? { topupId } : {}) };
      state.requests.push(accepted);
      startCreditAudit(state, accepted, creditWallet(cycle, sponsor, topupId), PRICE);
      startActivity(state, requestId, isAnalysis ? 'analysis' : 'chat', time);
      try { store.write(uid, state); }
      catch (error) {
        if (sponsor) ledger.settle(sponsor, uid, requestId, false);
        throw error;
      }
      const controller = new AbortController();
      const meter = providerMeter(uid, requestId);
      inFlight.set(uid, controller);
      let timer;
      let result;
      try {
        const stopped = new Promise(resolve => {
          controller.signal.addEventListener('abort', () => resolve({ code: controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled' }), { once: true });
          timer = setTimeout(() => controller.abort('timeout'), TIMEOUT_MS);
        });
        const input = progressReport ? { question, conversation: [], progressReport } : {
          question, conversation: contextOf(state.history), ...(trainingProgress ? { trainingProgress } : {})
        };
        const provided = answer(input, { signal: controller.signal, onDispatch: meter.onDispatch, onUsage: meter.onUsage });
        result = await Promise.race([provided, stopped]);
      } catch {
        result = { code: 'provider-error' };
      } finally {
        clearTimeout(timer);
        inFlight.delete(uid);
      }

      const current = store.read(uid);
      const request = findRequest(current, requestId);
      const providerSettledAt = now();
      meter.record(current, providerSettledAt);
      // No new source is substituted after a renewal, disconnect or refund while waiting.
      const latestCycle = sponsor && (source === 'individual' ? individualCycle(uid) : cycleOf(uid, source));
      const lot = topupId && topupOf(current, topupId);
      const validFunding = sponsor ? latestCycle?.ownerId === sponsor.ownerId && latestCycle.startsAt === sponsor.startsAt &&
        latestCycle.grantId === sponsor.grantId && latestCycle.membershipId === sponsor.membershipId &&
        (!sponsor.extra || (latestCycle.expiresAt > now() && canUseScope(sponsor.extra.scope, uid) && ledger.canSettle(sponsor, uid, requestId)))
        : topupId ? usableLot(lot) && (hasAccess(current, now()) || !!individualCycle(uid)) : hasAccess(current, now());
      const release = () => { if (sponsor) ledger.settle(sponsor, uid, requestId, false); };
      if (!request || !isPending(request)) {
        meter.persist(providerSettledAt);
        release();
        return fail(res, request?.status === 'interrupted' ? 'interrupted' : 'cancelled');
      }
      const validSession = authorized(req, uid);
      const validAnalysis = !progressReport || progressAnalysisAllowed(uid) === true;
      if (!validSession || !validFunding || !validAnalysis || !hasConsent(current) || (trainingProgress && !hasProgressConsent(current))) {
        settleCreditRequest(current, request, 'cancelled', now());
        store.write(uid, current);
        release();
        return fail(res, validSession ? 'cancelled' : 'not-signed-in');
      }
      if (!result?.ok) {
        const code = result?.code === 'timeout' ? 'timeout' : result?.code === 'cancelled' ? 'cancelled' : 'provider-error';
        settleCreditRequest(current, request, code, now());
        store.write(uid, current);
        release();
        return fail(res, code, replyBalance(uid, current, source));
      }

      const message = { requestId, question, answer: result.answer, sources: result.sources, createdAt: time,
        ...progressFlag, ...(progressReport ? { progressReport } : {}) };
      const completedAt = now();
      settleCreditRequest(current, request, 'done', completedAt);
      finishActivity(current, requestId, completedAt);
      if (sponsor) current.sponsorReceipt = { ...sponsor, requestId };
      else if (lot) {
        const spent = lot.spent;
        lot.spent += PRICE;
        recordLocalDebit(current, requestId, { wallet: 'individual-extra', orderId: lot.orderId, amount: lot.spent - spent }, completedAt);
      }
      else {
        const { credits, spentCredits } = current;
        current.credits -= PRICE;
        current.spentCredits += PRICE;
        recordLocalDebit(current, requestId, { wallet: 'manual', amount: credits - current.credits,
          spent: current.spentCredits - spentCredits }, completedAt);
        advanceAccessVersion(current);
      }
      current.history = [...current.history, message].slice(-MAX_HISTORY_EXCHANGES);
      store.write(uid, current);
      if (sponsor) settleReceipt(uid, current);
      return json(res, 200, { message: presentMessage(message, activityEntry(current, requestId, completedAt)),
        ...replyBalance(uid, current, source), replayed: false });
    }, { chat: true }),

    'GET /api/admin/buddy/access': handle((req, res) => {
      const userId = new URL(req.url, 'http://localhost').searchParams.get('userId');
      if (!validUserId(userId)) return fail(res, 'invalid-user');
      if (!userById(userId)) return fail(res, 'not-found');
      return json(res, 200, adminAccount(store.read(userId)));
    }, { admin: true }),

    'GET /api/admin/buddy/friends': handle((req, res) => {
      const ownerId = new URL(req.url, 'http://localhost').searchParams.get('ownerId');
      if (!validUserId(ownerId)) return fail(res, 'invalid-user');
      if (!userById(ownerId)) return fail(res, 'not-found');
      return json(res, 200, { group: groupAccount(friends.groupOf(ownerId)) });
    }, { admin: true }),

    'PUT /api/admin/buddy/friends': handle(async (req, res, adminId) => {
      const { ownerId, revision, action, limit, expiresAt, memberIds } = await readBody(req) || {};
      const admin = requireAdmin(req, res);
      if (admin?.id !== adminId) return;
      if (!validUserId(ownerId)) return fail(res, 'invalid-user');
      const target = userById(ownerId);
      if (!target) return fail(res, 'not-found');
      if (revision !== null && (typeof revision !== 'string' || revision.length > 64)) return fail(res, 'invalid-group');
      if (!['start', 'update', 'close'].includes(action)) return fail(res, 'invalid-group');
      const close = action === 'close';
      if (!close) {
        if (target.disabled || !validCredits(limit) || !Number.isSafeInteger(expiresAt) || expiresAt <= now() ||
            expiresAt > MAX_EXPIRES_AT || !Array.isArray(memberIds) || memberIds.length > MAX_GROUP_MEMBERS ||
            (action === 'start' && !memberIds.length) || new Set(memberIds).size !== memberIds.length) return fail(res, 'invalid-group');
        if (memberIds.some(uid => {
          const member = validUserId(uid) && userById(uid);
          return !member || member.disabled;
        })) return fail(res, 'invalid-group');
      }
      const result = friends.set(ownerId, revision, { close, start: action === 'start', limit, expiresAt, members: memberIds },
        (cycle, proposed) => proposed >= friendCredits.encumbered(cycle));
      const group = groupAccount(result.current);
      if (result.code) return fail(res, result.code, { group });
      audit?.(req, 'admin.buddy.friends.' + action, { user: admin, target });
      return json(res, 200, { group });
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
      const revoked = plan === 'none' || (expiresAt !== null && expiresAt <= now());
      const individualPending = request => isPending(request) && !request.sponsor;
      const cancelled = revoked && cancelPending(state, individualPending);
      if (!revoked && state.requests.some(individualPending)) return fail(res, 'pending');
      Object.assign(state, { plan, credits, expiresAt });
      advanceAccessVersion(state);
      store.write(userId, state);
      if (cancelled) inFlight.get(userId)?.abort();
      audit?.(req, 'admin.buddy.access', { user: admin, target });
      return json(res, 200, adminAccount(state));
    }, { admin: true })
  };

  const wallet = {
    eligible(uid) {
      const user = userById(uid);
      return enabled && !!user && !user.disabled && (hasAccess(store.read(uid), now()) || !!individualCycle(uid));
    },
    sharedTopupTargets(uid) {
      if (!enabled || !validUserId(uid) || !canUseExtra(uid)) return [];
      const trainer = ownerCycle(uid);
      const group = friends.groupOf(uid);
      return [
        ...(trainer?.ownerId === uid && trainer.expiresAt > now() ? [trainerScope(uid)] : []),
        ...(friends.active(group) ? [groupScope(group)] : [])
      ].map(({ source, scopeId, ownerId }) => ({ source, scopeId,
        targetKey: createHmac('sha256', secret).update(JSON.stringify(['buddy-shared-topup', source, scopeId, ownerId])).digest('base64url') }));
    },
    setSharedGrant({ userId, target, orderId, credits, active }) {
      if (!validUserId(userId) || !validUserId(target?.scopeId) || !['trainer', 'group'].includes(target.source) ||
          typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(orderId) ||
          !validCredits(credits) || credits < 1 || typeof active !== 'boolean') throw new Error('invalid Buddy shared top-up');
      if (!userById(userId)) return !active;
      const { source, scopeId } = target;
      const owned = source === 'trainer' ? scopeId === userId : friends.ownsGroup(userId, scopeId);
      if (!owned && active) return false;
      return sharedTopups.setGrant({ source, scopeId, ownerId: userId }, { orderId, credits, active }, { knownOnly: !owned });
    },
    setGrant({ userId, orderId, credits, active, refundedCredits = 0, knownOnly = false, reduceOnly = false }) {
      if (!validUserId(userId) || typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(orderId) ||
          !Number.isSafeInteger(credits) || credits < 1 || credits > MAX_CREDITS || typeof active !== 'boolean' ||
          !validCredits(refundedCredits) || refundedCredits > credits || typeof knownOnly !== 'boolean' || typeof reduceOnly !== 'boolean') {
        throw new Error('invalid Buddy top-up');
      }
      if (!userById(userId)) return; // Never recreate a balance for a deleted account.
      const state = store.read(userId);
      const lot = topupOf(state, orderId);
      if (knownOnly && !lot) return false;
      if (lot && lot.credits !== credits) throw new Error('Buddy top-up amount changed');
      const alreadyRefunded = lot?.refundedCredits ?? 0;
      if (reduceOnly && (!lot?.active || !active || alreadyRefunded > refundedCredits)) return false;
      if (lot?.active === active && alreadyRefunded === refundedCredits) return true;
      const updated = lot || { orderId, credits, spent: 0 };
      updated.active = active;
      if (refundedCredits) updated.refundedCredits = refundedCredits;
      else delete updated.refundedCredits;
      if (!lot) (state.topups ||= []).push(updated);
      store.write(userId, state);
      return true;
    }
  };

  return {
    routes,
    wallet,
    readActivity: store.readActivity,
    async readMetricsEvidence(uid, at = now()) {
      const state = await store.readSnapshot(uid);
      const snapshots = new Map();
      const credit = projectCreditAudit(state, at, RESERVATION_MS, (sponsor, requestId) => {
        const identity = JSON.stringify(sponsor);
        if (!snapshots.has(identity)) snapshots.set(identity, ledgerOf(sponsor).readSettlements(sponsor));
        return snapshots.get(identity)(uid, requestId, at);
      });
      return { activity: projectActivity(state, at), ...credit };
    },
    groupSubscriptionTarget: friends.canSubscribe,
    ownsGroupSubscription: friends.ownsGroup,
    removeUser(uid) {
      inFlight.get(uid)?.abort();
      // Preserve a completed billing debit even when the student deletes their chat and account.
      let profileRead = false;
      let keepProfile = false;
      let failed = false;
      try {
        const state = store.readPersisted(uid);
        profileRead = true;
        try { settleReceipt(uid, state); }
        catch (error) {
          const receipt = state.sponsorReceipt;
          if (!(error instanceof BuddyStorageError) || !receipt?.extra) throw error;
          sharedTopups.preserveReceipt(receipt, uid, receipt.requestId);
        }
        for (const { sponsor, id } of state.requests.filter(isPending)) {
          if (sponsor?.extra) sharedTopups.settle(sponsor, uid, id, false);
        }
      } catch (error) {
        // Retain a recoverable receipt until the deletion worker can retry the debit. A corrupt
        // profile that cannot be decoded can still be purged, as can the other local records.
        keepProfile = error instanceof BuddyStorageError && (profileRead || !!error.cause?.code);
        failed = keepProfile || !(error instanceof BuddyStorageError);
        console.error('Buddy receipt unavailable during account removal');
      }
      const cleanup = [sponsors.removeOwner, sharedTopups.removeOwner, friends.removeUser];
      if (!keepProfile) cleanup.unshift(store.removeUser);
      for (const remove of cleanup) {
        try { remove(uid); }
        catch { failed = true; }
      }
      if (failed) return false;
    }
  };
}
