import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBudgets } from '../budgets.js';
import { atomicWrite } from '../durable.js';
import { reminderAllowedAt, reminderQuietStartsWithin } from '../reminder-policy.js';
import { ChallengeError, LIMITS } from './limits.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RETENTION = 30 * DAY;
const PAGE = 25;
const MAX_EVENTS = 6000;
const MAX_PER_GROUP = 150;
const MAX_PUSH_PER_TICK = 20;
const KEY = /^[A-Za-z0-9_-]{1,80}$/;
const isKey = value => typeof value === 'string' && KEY.test(value);
const DELIVERY = new Set(['off', 'immediate', 'daily']);
const PUSH_KINDS = Object.freeze(['checkin-approved', 'achievement', 'reaction', 'comment']);
const NEWS_AUDIENCES = new Set(['following', 'group', 'interactions']);
const PREFERENCE_FIELDS = new Set(['id', 'delivery', 'pushKinds', 'newsAudience', 'mute']);
const ACHIEVEMENTS = Object.freeze({
  days7: '7 dias de treino',
  days15: '15 dias de treino',
  days30: '30 dias de treino',
  hours10: '10 horas de treino',
  'individual-goal': 'Meta individual atingida',
  'collective-goal': 'Meta coletiva atingida',
});
const NEWS_EVENTS = new Set(['checkin-approved', 'achievement']);
const COLLECTIVE_MILESTONE = 'collective-milestone';
const PAIR_EVENTS = new Set(['pair-invite', 'pair-cheer']);
function pushKind(event) {
  if (event.kind === COLLECTIVE_MILESTONE) return 'achievement';
  if (PAIR_EVENTS.has(event.kind)) return 'reaction';
  if (event.kind === 'reply') return 'comment';
  return event.kind;
}
const eventId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
const groupUnavailable = () => new ChallengeError(404, 'challenge-not-found', 'Desafio ou aviso indisponível.');
const badRequest = () => new ChallengeError(400, 'challenge-alert-invalid', 'Confira os dados do aviso.');

function canonicalPushKinds(values) {
  if (!Array.isArray(values) || values.length > PUSH_KINDS.length) return null;
  const kinds = PUSH_KINDS.filter(kind => values.includes(kind));
  return kinds.length === values.length ? kinds : null;
}

const pushKindsOf = policy => policy.pushKinds === undefined ? PUSH_KINDS : canonicalPushKinds(policy.pushKinds) ?? [];
const newsAudienceOf = policy => policy?.newsAudience ?? 'following';
const muteFor = (policy, userId) => policy?.newsMutes?.find(row => row.userId === userId);

function validMute(value) {
  return value && Object.keys(value).length === 2 && isKey(value.userId) && typeof value.muted === 'boolean';
}

const validSeq = value => Number.isSafeInteger(value) && value >= 0;
function validNewsPreference(policy) {
  const { newsAudience, newsPushSince, newsMutes } = policy;
  return (newsAudience === undefined || NEWS_AUDIENCES.has(newsAudience)) &&
    (newsPushSince === undefined || validSeq(newsPushSince)) &&
    (newsMutes === undefined || (Array.isArray(newsMutes) && newsMutes.length <= LIMITS.maxMembers &&
      newsMutes.every(row => row && isKey(row.userId) && typeof row.muted === 'boolean' && validSeq(row.since)) &&
      new Set(newsMutes.map(row => row.userId)).size === newsMutes.length));
}

function newEnoughForPush(event, policy) {
  if (!NEWS_EVENTS.has(event.kind)) return true;
  const mute = muteFor(policy, event.actorId);
  return newsAudienceOf(policy) !== 'interactions' && !mute?.muted &&
    event.seq > (policy.newsPushSince ?? 0) && event.seq > (mute?.since ?? 0);
}

const formatters = new Map();
function localTime(ms, timeZone) {
  if (!timeZone || typeof timeZone !== 'string' || timeZone.length > 128) return null;
  if (!formatters.has(timeZone)) {
    let format;
    try {
      format = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
      });
    } catch { return null; }
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value);
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(formatters.get(timeZone).formatToParts(ms).map(part => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function load(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value?.version !== 1 || !Number.isSafeInteger(value.seq) || !Array.isArray(value.events) ||
      !Array.isArray(value.policies) || !value.policies.every(validNewsPreference) || (value.recordedMilestones !== undefined &&
        (!Array.isArray(value.recordedMilestones) || !value.recordedMilestones.every(isKey)))) {
      throw new Error('invalid challenge activity store');
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, seq: 0, events: [], policies: [] };
    throw new ChallengeError(503, 'challenge-alert-store', 'Os avisos do desafio estão indisponíveis.');
  }
}

const label = event => {
  if (event.kind === COLLECTIVE_MILESTONE) return 'O grupo atingiu a meta coletiva de dias de treino.';
  if (event.kind === 'pair-invite') return 'Convidou você para formar uma dupla.';
  if (event.kind === 'pair-cheer') return 'Enviou um incentivo para a dupla.';
  if (event.kind === 'checkin-approved') return 'Compartilhou um check-in aprovado.';
  if (event.kind === 'comment') return 'Comentou no seu check-in.';
  if (event.kind === 'reply') return 'Respondeu ao seu comentário.';
  if (event.kind === 'reaction') return 'Seu check-in recebeu incentivo.';
  return ACHIEVEMENTS[event.achievement];
};

// The inbox keeps only references. Authorization comes from the current challenge at read
// and dispatch time, so removing a photo, reaction or membership affects old notices too.
export function createChallengeAlerts({
  dataDir, json, readBody, readSession, userById, social, readState, browserTarget, sendPush,
  enabled = () => true, now = Date.now, onError = () => {}
}) {
  const directory = path.join(dataDir, 'challenges');
  const file = path.join(directory, 'activity-alerts.json');
  const budgets = createBudgets({ now, budgets: {
    read: { max: 180, windowMs: HOUR }, write: { max: 120, windowMs: HOUR }, share: { max: 12, windowMs: HOUR }
  } });
  let storage;
  let dispatching = false;
  const state = () => storage ??= load(file);
  const policyFor = (challengeId, userId) => state().policies.find(p => p.challengeId === challengeId && p.userId === userId);
  const newPolicy = (challengeId, userId) => ({ challengeId, userId, delivery: 'off', readThrough: 0, pushCursor: 0, seen: [], shared: [] });
  const isMember = (challengeId, viewerId, includeAchievements = true) => isKey(challengeId)
    ? social.context({ challengeId, viewerId, includeAchievements }) : null;

  function commit(next) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(next), 0o600);
    storage = next;
  }

  function withPolicy(store, policy) {
    const rows = store.policies.filter(p => p.challengeId !== policy.challengeId || p.userId !== policy.userId);
    return { ...store, policies: [...rows, policy] };
  }

  function eventVisible(event, viewerId) {
    if (!event.recipients.includes(viewerId)) return false;
    if (event.kind === COLLECTIVE_MILESTONE) {
      return !!social.canSeeCollectiveMilestone?.({ challengeId: event.challengeId, viewerId });
    }
    if (PAIR_EVENTS.has(event.kind)) return !!social.canSeePairNotice?.({ viewerId, event });
    if (event.actorId === viewerId || !userById(event.actorId) || userById(event.actorId)?.disabled) return false;
    const { challengeId, actorId, checkinId, commentId, parentId, ownerId, kind } = event;
    if (kind === 'achievement' && !isMember(challengeId, actorId)?.achievements.includes(event.achievement)) return false;
    if (kind === 'reply' && (viewerId !== ownerId || !isKey(parentId))) return false;
    const news = NEWS_EVENTS.has(kind);
    return social.canSee({
      challengeId, viewerId, authorId: actorId, checkinId, commentId,
      ...(kind === 'reply' ? { parentId } : {}),
      ...(kind === 'reaction' ? { reactionUserId: actorId } : {}),
      followingOnly: news && !event.groupRecipients?.includes(viewerId),
      ...(news ? { newsEpoch: event.newsEpoch ?? 0 } : {})
    });
  }

  const unread = (event, policy) => event.seq > policy.readThrough && !policy.seen.includes(event.seq);
  const groupingKey = event => event.kind === 'reaction' ? 'reaction:' + event.checkinId : event.id;
  function visibleEvents(rows, challengeId, userId, at) {
    return rows.filter(event => event.challengeId === challengeId && event.createdAt >= at - RETENTION && eventVisible(event, userId));
  }

  function inbox(challengeId, userId, context, offset) {
    reconcileCollectiveMilestones(challengeId);
    const policy = policyFor(challengeId, userId) ?? newPolicy(challengeId, userId);
    const grouped = new Map();
    for (const event of visibleEvents(state().events, challengeId, userId, now()).reverse()) {
      const key = groupingKey(event);
      const row = grouped.get(key);
      if (row) row.read = row.read && !unread(event, policy);
      else grouped.set(key, {
        id: event.id, kind: event.kind, read: !unread(event, policy),
        ...(event.kind === COLLECTIVE_MILESTONE ? {} : { createdAt: event.createdAt }),
        ...(event.kind === 'reaction' || event.kind === COLLECTIVE_MILESTONE ? {} : { actor: userById(event.actorId)?.name || 'Participante' }),
        ...(event.checkinId ? { checkinId: event.checkinId } : {}),
        text: label(event)
      });
    }
    const rows = [...grouped.values()];
    return {
      delivery: policy.delivery, pushKinds: pushKindsOf(policy), browserReady: !!browserTarget(userId, readState(userId)),
      newsAudience: newsAudienceOf(policy),
      newsPeople: social.newsPeople({ challengeId, viewerId: userId })
        .map(person => ({ ...person, muted: !!muteFor(policy, person.id)?.muted })),
      unreadCount: rows.filter(row => !row.read).length,
      items: rows.slice(offset, offset + PAGE),
      nextOffset: offset + PAGE < rows.length ? offset + PAGE : null,
      achievements: context.achievements.map(key => ({ key, label: ACHIEVEMENTS[key], shared: policy.shared.includes(key) }))
    };
  }

  function newsRecipients(event, store) {
    const { challengeId, actorId, checkinId } = event;
    if (event.kind === 'checkin-approved' && !isKey(checkinId)) return null;
    const authorization = social.newsAudience({ challengeId, authorId: actorId, checkinId });
    if (!authorization) return null;
    const policies = new Map(store.policies.filter(row => row.challengeId === challengeId).map(row => [row.userId, row]));
    const recipients = [];
    const groupRecipients = [];
    for (const { id, following } of authorization.members) {
      const policy = policies.get(id);
      if (muteFor(policy, actorId)?.muted) continue;
      const mode = newsAudienceOf(policy);
      if (mode === 'group') groupRecipients.push(id);
      if (mode === 'group' || (mode === 'following' && following)) recipients.push(id);
    }
    return { recipients, newsEpoch: authorization.epoch, ...(groupRecipients.length ? { groupRecipients } : {}) };
  }

  function append(event, store = state(), audience) {
    if (store.events.some(row => row.id === event.id)) return store;
    const admission = NEWS_EVENTS.has(event.kind) ? newsRecipients(event, store) : { recipients: audience ?? [event.ownerId] };
    if (!admission) return store;
    const entry = { ...event, ...admission, seq: store.seq + 1,
      recipients: [...new Set(admission.recipients.filter(uid => uid && uid !== event.actorId))] };
    if (!entry.recipients.length) return store;
    const recent = store.events.filter(row => row.createdAt >= now() - RETENTION);
    const local = recent.filter(row => row.challengeId === entry.challengeId);
    const drop = new Set(local.slice(0, Math.max(0, local.length + 1 - MAX_PER_GROUP)).map(row => row.id));
    return { ...store, seq: entry.seq, events: [...recent.filter(row => !drop.has(row.id)), entry].slice(-MAX_EVENTS) };
  }

  function reconcileCollectiveMilestones(challengeId) {
    const current = state();
    let next = current;
    const recorded = new Set(current.recordedMilestones);
    const expiredBefore = now() - RETENTION;
    for (const { challengeId: id, createdAt, recipients } of social.collectiveMilestones?.(challengeId) ?? []) {
      if (recorded.has(id)) continue;
      recorded.add(id);
      if (createdAt >= expiredBefore) {
        next = append({ id: eventId(COLLECTIVE_MILESTONE, id), kind: COLLECTIVE_MILESTONE,
          challengeId: id, createdAt }, next, recipients);
      }
    }
    // The receipt and inbox entry share one commit. The source milestone remains in
    // the challenge, so a failed commit can retry without reviving an expired notice.
    if (recorded.size !== (current.recordedMilestones?.length ?? 0)) {
      commit({ ...next, recordedMilestones: [...recorded] });
    }
  }

  function record(event) {
    if (!enabled()) return;
    if (event.kind === 'challenge-removed') {
      const current = state();
      const policies = current.policies.filter(row => row.challengeId !== event.challengeId);
      const events = current.events.filter(row => row.challengeId !== event.challengeId);
      const recordedMilestones = (current.recordedMilestones ?? []).filter(id => id !== event.challengeId);
      if (events.length !== current.events.length || policies.length !== current.policies.length ||
        recordedMilestones.length !== (current.recordedMilestones?.length ?? 0)) {
        commit({ ...current, events, policies, recordedMilestones });
      }
      return;
    }
    if (event.kind === 'membership-removed') {
      removeUser(event.actorId, event.challengeId);
      return;
    }
    if (event.kind === COLLECTIVE_MILESTONE) {
      reconcileCollectiveMilestones(event.challengeId);
      return;
    }
    const pairEvent = PAIR_EVENTS.has(event.kind);
    if (!pairEvent && !['checkin-approved', 'reaction', 'comment', 'reply'].includes(event.kind)) return;
    if (event.kind === 'reply' && ![event.checkinId, event.commentId, event.parentId, event.ownerId].every(isKey)) return;
    const current = state();
    const next = append({
      id: eventId(event.challengeId, event.id), kind: event.kind,
      challengeId: event.challengeId, actorId: event.actorId, ownerId: event.ownerId,
      ...(pairEvent ? { pairId: event.pairId, pairEventId: event.id } : { checkinId: event.checkinId, commentId: event.commentId }),
      ...(event.kind === 'reply' ? { parentId: event.parentId } : {}),
      createdAt: event.createdAt
    }, current);
    if (next !== current) commit(next);
  }

  function guard(kind, handle, hasBody = false) {
    return async (req, res) => {
      if (!enabled()) return json(res, 404, { code: 'challenges-off', error: 'Os avisos dos desafios estão desativados.' });
      const user = readSession(req);
      if (!user) return json(res, 401, { code: 'not-signed-in', error: 'Entre na sua conta para ver os avisos.' });
      const wait = budgets.take(kind, user.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'Aguarde um pouco para tentar novamente.' }, { 'Retry-After': String(wait) });
      try {
        const query = new URL(req.url, 'http://localhost').searchParams;
        const body = hasBody ? await readBody(req, { limit: 4096 }) : null;
        if (hasBody && readSession(req)?.id !== user.id) {
          return json(res, 401, { code: 'not-signed-in', error: 'Entre na sua conta para ver os avisos.' });
        }
        const id = hasBody ? body?.id : query.get('id');
        const context = isMember(id, user.id);
        if (!context) throw groupUnavailable();
        return handle({ userId: user.id, id, body, query, context, res });
      } catch (error) {
        if (!(error instanceof ChallengeError)) throw error;
        return json(res, error.status, { code: error.code, error: error.message });
      }
    };
  }

  const routes = {
    'GET /api/challenges/alerts': guard('read', ({ id, userId, context, query, res }) => {
      const offset = Number(query.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest();
      return json(res, 200, inbox(id, userId, context, offset));
    }),
    'PATCH /api/challenges/alerts/preference': guard('write', ({ id, userId, body, context, res }) => {
      const hasDelivery = Object.hasOwn(body, 'delivery');
      const hasKinds = Object.hasOwn(body, 'pushKinds');
      const hasAudience = Object.hasOwn(body, 'newsAudience');
      const hasMute = Object.hasOwn(body, 'mute');
      const kinds = hasKinds ? canonicalPushKinds(body.pushKinds) : null;
      if ((!hasDelivery && !hasKinds && !hasAudience && !hasMute) ||
        Object.keys(body).some(field => !PREFERENCE_FIELDS.has(field)) ||
        (hasDelivery && !DELIVERY.has(body.delivery)) || (hasKinds && !kinds) ||
        (hasAudience && !NEWS_AUDIENCES.has(body.newsAudience)) ||
        (hasMute && (!validMute(body.mute) || body.mute.userId === userId))) throw badRequest();
      // Pending milestones recorded under the previous preference belong before its new cursor.
      reconcileCollectiveMilestones(id);
      const policy = policyFor(id, userId) ?? newPolicy(id, userId);
      if (hasMute && (body.mute.muted || !muteFor(policy, body.mute.userId)) &&
        !social.canSee({ challengeId: id, viewerId: userId, authorId: body.mute.userId })) throw groupUnavailable();
      if (hasDelivery && body.delivery !== 'off' && !browserTarget(userId, readState(userId))) {
        throw new ChallengeError(409, 'challenge-alert-browser', 'Ative as notificações em um navegador, nas configurações do BudBoost.');
      }
      const store = state();
      const next = { ...policy };
      const changedAudience = hasAudience && body.newsAudience !== newsAudienceOf(policy);
      const changedMute = hasMute && body.mute.muted !== !!muteFor(policy, body.mute.userId)?.muted;
      if (changedAudience) {
        next.newsAudience = body.newsAudience;
        next.newsPushSince = store.seq;
      }
      if (changedMute) {
        if (!muteFor(policy, body.mute.userId) && (policy.newsMutes?.length ?? 0) >= LIMITS.maxMembers) {
          throw new ChallengeError(409, 'challenge-alert-mute-limit', 'O limite de colegas silenciados foi atingido.');
        }
        next.newsMutes = [...(policy.newsMutes ?? []).filter(row => row.userId !== body.mute.userId), { ...body.mute, since: store.seq }];
      }
      if (hasDelivery && policy.delivery !== body.delivery) {
        next.delivery = body.delivery;
        next.pushCursor = store.seq;
      }
      const previousKinds = pushKindsOf(policy);
      const changedKinds = hasKinds && (kinds.length !== previousKinds.length || kinds.some((kind, i) => kind !== previousKinds[i]));
      if (changedKinds) {
        next.pushKinds = kinds;
        next.pushKindSince = { ...policy.pushKindSince };
        // Skip entries recorded before a category was re-enabled without consuming other
        // categories' pending push, or removing anything from the inbox.
        for (const kind of kinds) {
          if (!previousKinds.includes(kind)) next.pushKindSince[kind] = store.seq;
        }
      }
      if (changedAudience || changedMute || changedKinds || next.delivery !== policy.delivery) {
        commit(withPolicy(store, next));
      }
      return json(res, 200, inbox(id, userId, context, 0));
    }, true),
    'POST /api/challenges/alerts/read': guard('write', ({ id, userId, body, res }) => {
      if (Object.keys(body).length !== 2 || !(body.all === true || isKey(body.alertId))) throw badRequest();
      reconcileCollectiveMilestones(id);
      const policy = policyFor(id, userId) ?? newPolicy(id, userId);
      const rows = visibleEvents(state().events, id, userId, now());
      let updated;
      if (body.all === true) updated = { ...policy, readThrough: state().seq, seen: [] };
      else {
        const item = rows.find(row => row.id === body.alertId);
        if (!item) throw groupUnavailable();
        const siblings = rows.filter(row => groupingKey(row) === groupingKey(item));
        const currentSeen = new Set(policy.seen);
        for (const row of siblings) currentSeen.add(row.seq);
        updated = { ...policy, seen: rows.filter(row => currentSeen.has(row.seq)).map(row => row.seq) };
      }
      commit(withPolicy(state(), updated));
      return json(res, 200, { ok: true });
    }, true),
    'POST /api/challenges/alerts/share': guard('share', ({ id, userId, body, context, res }) => {
      if (Object.keys(body).length !== 2 || !isKey(body.achievement) || !Object.hasOwn(ACHIEVEMENTS, body.achievement)) throw badRequest();
      const achievement = body.achievement;
      if (!context.achievements.includes(achievement)) throw new ChallengeError(409, 'challenge-achievement-unearned', 'A conquista ainda não foi atingida.');
      const policy = policyFor(id, userId) ?? newPolicy(id, userId);
      if (!policy.shared.includes(achievement)) {
        const next = append({
          id: eventId('achievement', id, userId, achievement), kind: 'achievement', challengeId: id,
          actorId: userId, achievement, createdAt: now()
        });
        commit(withPolicy(next, { ...policy, shared: [...policy.shared, achievement] }));
      }
      return json(res, 200, inbox(id, userId, context, 0));
    }, true)
  };

  async function tick() {
    if (!enabled() || dispatching) return;
    dispatching = true;
    try {
      reconcileCollectiveMilestones();
      const store = state();
      const at = now();
      const deliveries = [];
      const updates = new Map();
      const recentByGroup = new Map();
      const latestPush = new Map();
      for (const event of store.events) {
        if (at - event.createdAt > DAY) continue;
        if (!recentByGroup.has(event.challengeId)) recentByGroup.set(event.challengeId, []);
        recentByGroup.get(event.challengeId).push(event);
      }
      for (const { userId, lastPushAt } of store.policies) {
        latestPush.set(userId, Math.max(lastPushAt || 0, latestPush.get(userId) || 0));
      }
      const policiesInOrder = [...store.policies].sort((a, b) => (a.lastPushAt || 0) - (b.lastPushAt || 0));
      for (const policy of policiesInOrder) {
        if (deliveries.length >= MAX_PUSH_PER_TICK) break;
        if (policy.delivery === 'off' || policy.pushCursor >= store.seq) continue;
        const { challengeId, userId } = policy;
        const candidates = recentByGroup.get(challengeId)?.filter(event =>
          event.seq > policy.pushCursor && unread(event, policy) && event.recipients.includes(userId));
        if (!candidates?.length) continue;
        const context = isMember(challengeId, userId, false);
        if (!context) continue;
        const profile = readState(userId);
        const zone = profile?.reminderPolicy?.quiet?.timeZone || profile?.reminder?.tz || context.timeZone;
        const local = localTime(at, zone) || localTime(at, context.timeZone);
        if (!local || !reminderAllowedAt(profile, at, context.timeZone)) continue;
        if (policy.delivery === 'daily' && (local.hour < 18 || policy.pushDay === local.day)) continue;
        if (at - latestPush.get(userId) < 15 * 60_000) continue;
        const target = browserTarget(userId, profile);
        if (!target) continue;
        const kinds = pushKindsOf(policy);
        if (!candidates.some(event => {
          const kind = pushKind(event);
          return kinds.includes(kind) && event.seq > (policy.pushKindSince?.[kind] ?? 0) &&
            newEnoughForPush(event, policy) && eventVisible(event, userId);
        })) continue;
        const ttl = reminderQuietStartsWithin(profile, at, 300, context.timeZone) ?? 300;
        if (ttl < 1) continue;
        latestPush.set(userId, at);
        updates.set(policy, { ...policy, pushCursor: store.seq, pushDay: local.day, lastPushAt: at });
        deliveries.push({ userId, target, ttl, payload: {
          title: 'BudBoost',
          body: policy.delivery === 'daily' ? 'Seu resumo dos desafios está na caixa de avisos.' : 'Você tem novidade em um desafio.',
          tag: `budboost-challenge-${challengeId}`, challengeId
        } });
      }
      if (!deliveries.length) return;
      // Persist the attempt before contacting Web Push. Ambiguous transport failures must
      // not resend after a restart. All activity is still available in the inbox.
      commit({ ...store, policies: store.policies.map(policy => updates.get(policy) ?? policy) });
      await Promise.allSettled(deliveries.map(async ({ userId, target, payload, ttl }) => sendPush(userId, payload, target, ttl)));
    } catch (error) { onError(error); }
    finally { dispatching = false; }
  }

  function removeUser(userId, challengeId) {
    const store = state();
    const inScope = row => !challengeId || challengeId === row.challengeId;
    const policies = store.policies.filter(row => !inScope(row) || row.userId !== userId)
      .map(row => inScope(row) && muteFor(row, userId)
        ? { ...row, newsMutes: row.newsMutes.filter(mute => mute.userId !== userId) } : row);
    const events = store.events.filter(row => !inScope(row) || (row.actorId !== userId && row.ownerId !== userId))
      .map(row => inScope(row) && row.recipients.includes(userId) ? {
        ...row, recipients: row.recipients.filter(uid => uid !== userId),
        ...(row.groupRecipients ? { groupRecipients: row.groupRecipients.filter(uid => uid !== userId) } : {})
      } : row)
      .filter(row => row.recipients.length);
    if (policies.length === store.policies.length && events.length === store.events.length &&
      policies.every((row, index) => row === store.policies[index]) && events.every((row, index) => row === store.events[index])) return;
    commit({ ...store, events, policies });
  }

  return { routes, record, tick, removeUser, stop: budgets.stop };
}
