import { createWindow } from '../rate-limit.js';
import { ChallengeError, LIMITS } from './limits.js';
import { published } from './social.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const INVITE_TTL = 7 * DAY;
const CHEERS_PER_DAY = 3;
const CHEER_INTERVAL = 5000;
const CHEER_HISTORY = 24;
const CHEER_CODES = ['boa', 'bora', 'constancia'];
const OPERATIONS = {
  invite: ['userId'], accept: ['pairId'], end: ['pairId'],
  goal: ['pairId', 'targetDays', 'weekStart'], 'confirm-goal': ['pairId', 'targetDays', 'weekStart'], cheer: ['pairId', 'code']
};
const invalid = () => new ChallengeError(400, 'challenge-pair-invalid', 'Confira os dados da dupla.');
const pairNotFound = () => new ChallengeError(404, 'challenge-pair-not-found', 'Dupla ou convite indisponível.');
const inviteUnavailable = () => new ChallengeError(409, 'challenge-pair-invite', 'Não foi possível enviar o convite.');
const changedGoal = () => new ChallengeError(409, 'challenge-pair-goal-changed', 'A meta ou a semana mudou. Atualize a dupla e tente novamente.');
const ended = () => new ChallengeError(409, 'challenge-ended', 'Este desafio já terminou.');
const rateLimited = () => new ChallengeError(429, 'challenge-pair-rate-limit', 'Aguarde antes de tentar novamente.');
const uidValid = id => typeof id === 'string' && id.length > 0 && id.length <= 64;
const keyValid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id);
const timeValid = at => Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15;
const targetValid = n => Number.isSafeInteger(n) && n >= 1 && n <= 14;
const epochDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
const dayValid = day => Number.isFinite(epochDay(day)) && new Date(epochDay(day)).toISOString().slice(0, 10) === day;
const hasMember = (pair, uid) => pair.inviterId === uid || pair.inviteeId === uid;
const otherMember = (pair, uid) => pair.inviterId === uid ? pair.inviteeId : pair.inviterId;
const inviteEventId = pair => `pair-invite:${pair.id}`;
const cheerEventId = cheer => `pair-cheer:${cheer.id}`;

function weekOf(day) {
  // Work on the local calendar date rather than subtracting time in the challenge's zone.
  const date = new Date(epochDay(day));
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

export function validPairData(group) {
  if (group.pairs === undefined) return true;
  if (!Array.isArray(group.pairs) || group.pairs.length > Math.floor(LIMITS.maxMembers / 2)) return false;
  const members = new Set(group.members.map(row => row?.userId));
  const paired = new Set();
  const ids = new Set();
  return group.pairs.every(pair => {
    if (!keyValid(pair?.id) || ids.has(pair.id) || !uidValid(pair.inviterId) || !uidValid(pair.inviteeId) ||
        pair.inviterId === pair.inviteeId || !members.has(pair.inviterId) || !members.has(pair.inviteeId) ||
        paired.has(pair.inviterId) || paired.has(pair.inviteeId) || !timeValid(pair.invitedAt) ||
        !timeValid(pair.expiresAt) || pair.expiresAt <= pair.invitedAt) return false;
    ids.add(pair.id);
    paired.add(pair.inviterId);
    paired.add(pair.inviteeId);
    if (pair.acceptedAt === undefined) return pair.goal === undefined && pair.cheers === undefined;
    if (!timeValid(pair.acceptedAt) || pair.acceptedAt < pair.invitedAt || pair.acceptedAt >= pair.expiresAt) return false;
    const goal = pair.goal;
    if (goal !== undefined && (!targetValid(goal?.targetDays) || !dayValid(goal.weekStart) ||
        weekOf(goal.weekStart) !== goal.weekStart || !hasMember(pair, goal.proposedBy) || typeof goal.confirmed !== 'boolean')) return false;
    if (pair.cheers === undefined) return true;
    return Array.isArray(pair.cheers) && pair.cheers.length <= CHEER_HISTORY && new Set(pair.cheers.map(item => item?.id)).size === pair.cheers.length &&
      pair.cheers.every(item => keyValid(item?.id) && hasMember(pair, item.actorId) && CHEER_CODES.includes(item.code) &&
        timeValid(item.createdAt) && item.createdAt >= pair.acceptedAt);
  });
}

function dropPairs(group, remove) {
  if (!group.pairs?.some(remove)) return group;
  return { ...group, pairs: group.pairs.filter(pair => !remove(pair)) };
}

export const withoutMemberPairs = (group, uid) => dropPairs(group, pair => hasMember(pair, uid));
export const withoutPairsBetween = (group, a, b) => dropPairs(group, pair => hasMember(pair, a) && hasMember(pair, b));

function currentPair(pair, group, now, viewerOf) {
  return (pair.acceptedAt !== undefined || pair.expiresAt > now) &&
    viewerOf(group, pair.inviterId).canSeeMember(pair.inviteeId) && viewerOf(group, pair.inviteeId).canSeeMember(pair.inviterId);
}

export function canSeePairEvent(group, event, { now, viewerOf, dayAt, phase }) {
  if (!group || event.challengeId !== group.id || phase(group, dayAt(now, group.timeZone)) === 'ended') return false;
  const pair = group.pairs?.find(row => row.id === event.pairId);
  if (!pair || !currentPair(pair, group, now, viewerOf) || !hasMember(pair, event.actorId) ||
      otherMember(pair, event.actorId) !== event.ownerId) return false;
  if (event.kind === 'pair-invite') {
    return pair.acceptedAt === undefined && event.id === inviteEventId(pair) && pair.inviterId === event.actorId;
  }
  return event.kind === 'pair-cheer' && pair.acceptedAt !== undefined &&
    !!pair.cheers?.some(item => cheerEventId(item) === event.id && item.actorId === event.actorId);
}

function progress(group, pair, today, weekStart) {
  const days = new Set();
  for (const checkin of group.checkins) {
    if (hasMember(pair, checkin.userId) && published(checkin) && checkin.createdAt > pair.acceptedAt &&
        checkin.day >= weekStart && checkin.day <= today && checkin.day >= group.startDate && checkin.day <= group.endDate) {
      days.add(JSON.stringify([checkin.userId, checkin.day]));
    }
  }
  return days.size;
}

function requestBody(body) {
  if (!body || Array.isArray(body) || typeof body.operation !== 'string' || !Object.hasOwn(OPERATIONS, body.operation) ||
      typeof body.id !== 'string' || !body.id) throw invalid();
  const fields = OPERATIONS[body.operation];
  if (Object.keys(body).length !== fields.length + 2 || fields.some(field => !Object.hasOwn(body, field))) throw invalid();
  if (body.operation === 'invite' ? !uidValid(body.userId) : !keyValid(body.pairId)) throw invalid();
  if (fields.includes('targetDays') && (!targetValid(body.targetDays) || !dayValid(body.weekStart))) throw invalid();
  if (body.operation === 'cheer' && !CHEER_CODES.includes(body.code)) throw invalid();
  return body;
}

export function createPairRoutes({ guard, json, store, groupOf, viewerOf, person, now, token, dayAt, phase, socialEvent }) {
  const invites = createWindow({ max: 6, windowMs: HOUR, now });

  function context(group, uid, at) {
    const viewer = viewerOf(group, uid);
    if (!viewer.canSeeMember(uid)) throw pairNotFound();
    const today = dayAt(at, group.timeZone);
    const open = phase(group, today) !== 'ended';
    const pairs = open ? (group.pairs ?? []).filter(pair => currentPair(pair, group, at, viewerOf)) : [];
    const available = open ? group.members.filter(member => member.userId !== uid && viewer.canSeeMember(member.userId))
      .map(({ userId }) => person(userId)) : [];
    return { today, weekStart: weekOf(today), open, pairs, available };
  }

  function view(group, uid, ctx) {
    const { pairs, available, today, weekStart } = ctx;
    const pair = pairs.find(row => hasMember(row, uid));
    if (!pair) return { pair: null, available, weekStart };
    const active = pair.acceptedAt !== undefined;
    const goal = active && pair.goal?.weekStart === weekStart ? {
      targetDays: pair.goal.targetDays, weekStart,
      confirmed: pair.goal.confirmed, proposedByMe: pair.goal.proposedBy === uid,
      completedDays: pair.goal.confirmed ? progress(group, pair, today, weekStart) : 0
    } : null;
    const cheers = (pair.cheers ?? []).slice().reverse().map(({ id, actorId, code, createdAt }) => ({ id, mine: actorId === uid, code, createdAt }));
    return {
      pair: { id: pair.id, status: active ? 'active' : pair.inviterId === uid ? 'outgoing' : 'incoming',
        partner: person(otherMember(pair, uid)), goal, cheers }, available, weekStart
    };
  }

  function mutate(group, uid, at, ctx, body) {
    const { operation } = body;
    const stored = group.pairs ?? [];
    const current = ctx.pairs.find(pair => hasMember(pair, uid));
    if (operation === 'invite') {
      if (current?.inviterId === uid && current.inviteeId === body.userId && current.acceptedAt === undefined) return null;
      if (invites.take(uid)) throw rateLimited();
      if (current || !ctx.available.some(member => member.id === body.userId) || ctx.pairs.some(pair => hasMember(pair, body.userId))) {
        throw inviteUnavailable();
      }
      const newPair = { id: token(), inviterId: uid, inviteeId: body.userId, invitedAt: at, expiresAt: at + INVITE_TTL };
      const retained = stored.filter(row => !hasMember(row, uid) && !hasMember(row, body.userId) &&
        (row.acceptedAt !== undefined || row.expiresAt > at));
      return { pairs: [...retained, newPair], event: {
        id: inviteEventId(newPair), kind: 'pair-invite', challengeId: group.id, actorId: uid, ownerId: body.userId, pairId: newPair.id
      } };
    }
    if (!current || current.id !== body.pairId) throw pairNotFound();
    const update = (pair, event) => ({ pairs: stored.map(row => row === current ? pair : row), event });
    if (operation === 'end') return { pairs: stored.filter(row => row !== current) };
    if (operation === 'accept') {
      if (current.inviteeId !== uid) throw pairNotFound();
      return current.acceptedAt === undefined ? update({ ...current, acceptedAt: at }) : null;
    }
    if (current.acceptedAt === undefined) throw pairNotFound();
    if (operation === 'cheer') {
      const history = current.cheers ?? [];
      const mine = history.filter(item => item.actorId === uid);
      const last = mine.at(-1);
      if (last && at - last.createdAt < CHEER_INTERVAL) {
        if (last.code === body.code) return null;
        throw rateLimited();
      }
      if (mine.filter(item => dayAt(item.createdAt, group.timeZone) === ctx.today).length >= CHEERS_PER_DAY) throw rateLimited();
      const cheer = { id: token(), actorId: uid, code: body.code, createdAt: at };
      return update({ ...current, cheers: [...history, cheer].slice(-CHEER_HISTORY) }, {
        id: cheerEventId(cheer), kind: 'pair-cheer', challengeId: group.id, actorId: uid, ownerId: otherMember(current, uid), pairId: current.id
      });
    }
    if (body.weekStart !== ctx.weekStart) throw changedGoal();
    const goal = current.goal?.weekStart === ctx.weekStart ? current.goal : null;
    if (operation === 'goal') {
      return goal?.targetDays === body.targetDays ? null
        : update({ ...current, goal: { targetDays: body.targetDays, weekStart: ctx.weekStart, proposedBy: uid, confirmed: false } });
    }
    if (!goal || goal.targetDays !== body.targetDays || goal.proposedBy === uid) throw changedGoal();
    return goal.confirmed ? null : update({ ...current, goal: { ...goal, confirmed: true } });
  }

  return {
    'GET /api/challenges/pair': guard('read', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      return json(res, 200, view(group, user.id, context(group, user.id, now())));
    }),
    'POST /api/challenges/pair': guard('relationship', ({ user, res, body }) => {
      const group = groupOf(requestBody(body).id, user.id);
      const at = now();
      const ctx = context(group, user.id, at);
      if (!ctx.open) throw ended();
      const result = mutate(group, user.id, at, ctx, body);
      if (!result) return json(res, 200, view(group, user.id, ctx));
      const updated = { ...group, pairs: result.pairs };
      store.save(updated);
      if (result.event) socialEvent(result.event);
      return json(res, 200, view(updated, user.id, context(updated, user.id, at)));
    }, { body: true, limit: 4096 })
  };
}
