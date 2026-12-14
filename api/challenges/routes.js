import { createHash, randomBytes } from 'node:crypto';
import { createBudgets } from '../budgets.js';
import { ChallengeError, LIMITS, MAX_JSON_UPLOAD } from './limits.js';
import { cleanPhoto } from './photo.js';
import { createModerationRoutes } from './moderation-routes.js';
import { createChallengeStore, firstNewsPublication, isDebutCheckin, withoutMember } from './store.js';
import { canSeeConversation, conversationAudience, dropInteractions, memberView, published, quickReactionFor, socialView, visibleComment, visibleThread } from './social.js';
import { createSocialRoutes, pageOffset, withCheckin } from './social-routes.js';
import { canSeePairEvent, createPairRoutes } from './pair-routes.js';
import { createWeeklySources, readWeeklyCursor, weeklyProjection, weeklyWindow } from './weekly.js';
import { approvedDays, groupStatsFor, summarizeChallengeMetrics } from './metrics.js';
import { NOTICE_RETURN_WINDOW } from './notice-returns.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FEED_PAGE = 30;
const dayFormats = new Map();
const token = () => randomBytes(16).toString('base64url');
const digest = code => createHash('sha256').update(code).digest('hex');
const notFound = () => new ChallengeError(404, 'challenge-not-found', 'Desafio ou check-in não encontrado.');
const forbidden = () => new ChallengeError(403, 'organizer-required', 'Só quem organiza o desafio pode executar esta ação.');
const ended = () => new ChallengeError(409, 'challenge-ended', 'Este desafio já terminou.');
const joined = (group, uid) => group.members.some(member => member.userId === uid);
const TEAM_FIELDS = Object.freeze({ create: ['name'], rename: ['teamId', 'name'], remove: ['teamId'], assign: ['userId', 'teamId'] });
const invalidTeam = message => new ChallengeError(400, 'challenge-team-invalid', message);

function text(value, max, required = true) {
  const clean = typeof value === 'string' ? value.normalize('NFC').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim() : '';
  if ((required && !clean) || clean.length > max) {
    throw new ChallengeError(400, 'challenge-text', `Preenche o texto com até ${max} caracteres.`);
  }
  return clean;
}

const nameKey = name => name.normalize('NFD').replace(/\p{Mark}/gu, '').toLocaleLowerCase('pt-BR');

function teamName(value, teams, exceptId) {
  const name = text(value, LIMITS.maxTeamNameLength).replace(/\s+/gu, ' ');
  if (teams.some(team => team.id !== exceptId && nameKey(team.name) === nameKey(name))) {
    throw invalidTeam('Escolha nomes diferentes para as equipes.');
  }
  return name;
}

function initialTeams(names) {
  if (names === undefined) return undefined;
  if (!Array.isArray(names) || names.length < 2 || names.length > LIMITS.maxTeams) {
    throw invalidTeam(`Informe entre 2 e ${LIMITS.maxTeams} equipes para o desafio.`);
  }
  const teams = [];
  for (const name of names) teams.push({ id: token(), name: teamName(name, teams) });
  return teams;
}

function validTeamChange(body) {
  if (!body || typeof body.id !== 'string' || typeof body.operation !== 'string' || !Object.hasOwn(TEAM_FIELDS, body.operation)) return false;
  const fields = TEAM_FIELDS[body.operation];
  return Object.keys(body).length === fields.length + 2 && ['id', 'operation', ...fields].every(field => Object.hasOwn(body, field));
}

function withSharedRank(board) {
  let place = 0;
  return board.map((row, index) => {
    if (index === 0 || row.points !== board[index - 1].points) place = index + 1;
    return { ...row, rank: place };
  });
}

function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ChallengeError(400, 'challenge-date', 'Usa as datas no formato AAAA-MM-DD.');
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new ChallengeError(400, 'challenge-date', 'Escolhe datas válidas para o desafio.');
  return date.getTime();
}

const inclusiveDays = ({ startDate, endDate }) => (isoDate(endDate) - isoDate(startDate)) / DAY + 1;

function validateIndividualGoal(value, collectiveGoalDays, duration, allowClear = false) {
  if (!Number.isSafeInteger(collectiveGoalDays) || collectiveGoalDays < 1) {
    throw new ChallengeError(400, 'challenge-individual-goal', 'Defina uma meta coletiva antes de propor uma meta individual.');
  }
  if (allowClear && value === null) return;
  const limit = Math.min(collectiveGoalDays, duration);
  if (!Number.isSafeInteger(value) || value < 1 || value > limit) {
    throw new ChallengeError(400, 'challenge-individual-goal', `Informe um número inteiro entre 1 e ${limit} dias válidos para a meta individual.`);
  }
}

function normalizeZone(value) {
  if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(value)) {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: value }).resolvedOptions().timeZone; }
    catch { /* an invalid time zone */ }
  }
  throw new ChallengeError(400, 'challenge-time-zone', 'Escolhe um fuso horário válido para o desafio.');
}

function dayAt(instant, timeZone) {
  if (!dayFormats.has(timeZone)) {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (dayFormats.size >= 64) dayFormats.delete(dayFormats.keys().next().value);
    dayFormats.set(timeZone, format);
  }
  const parts = dayFormats.get(timeZone).formatToParts(instant);
  const part = key => parts.find(p => p.type === key).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const phase = (group, today) => today < group.startDate ? 'upcoming' : today > group.endDate ? 'ended' : 'open';
const isPerceivedEffort = value => Number.isInteger(value) && value >= 1 && value <= 5;

function checkWorkout(workoutId, state, today, timeZone) {
  const id = typeof workoutId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(workoutId) ? workoutId : null;
  const workout = id && Array.isArray(state?.workouts) && state.workouts.find(item => item?.id === id);
  const time = workout?.end ?? workout?.start;
  if (workout && (Number.isFinite(time) && Math.abs(time) < 8.64e15 ? dayAt(time, timeZone) === today : workout.d === today)) return id;
  throw new ChallengeError(422, 'challenge-workout', 'Escolhe um treino registrado na tua conta no dia do desafio.');
}

// Match workoutDuration in frontend/src/lib/history.js for numeric and older string timestamps.
function workoutTimestamp(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const time = Number(value);
  return Number.isFinite(time) && Math.abs(time) < 8.64e15 ? time : null;
}

function durationOnDay(workout, day, timeZone) {
  const start = workoutTimestamp(workout?.start);
  const end = workoutTimestamp(workout?.end);
  if (start === null || end === null || end <= start || dayAt(end, timeZone) !== day) return null;
  return (end - start) / 1000;
}

export function createChallengeRoutes({ dataDir, json, readBody, readSession, userById, readState, addressOf,
  on = () => true, now = Date.now, onSocialEvent, onNoticeBlock, requirePublicationRules = () => true, requireAdmin, audit }) {
  const store = createChallengeStore(dataDir, now);
  const weeklySources = createWeeklySources(dayAt);
  const budgets = createBudgets({ now, budgets: {
    read: { max: 300, windowMs: HOUR },
    photo: { max: 600, windowMs: HOUR },
    write: { max: 60, windowMs: HOUR },
    invite: { max: 30, windowMs: HOUR },
    address: { max: 240, windowMs: HOUR },
    upload: { max: 30, windowMs: HOUR },
    relationship: { max: 80, windowMs: HOUR },
    reaction: { max: 120, windowMs: HOUR },
    comment: { max: 40, windowMs: HOUR },
    report: { max: 10, windowMs: HOUR }
  } });
  let uploads = 0;

  function guard(budget, handle, { body: hasBody = false, limit } = {}) {
    return async (req, res) => {
      if (!on()) return json(res, 404, { code: 'challenges-off', error: 'Os desafios em grupo estão desativados.' });
      const initialUser = readSession(req);
      if (!initialUser) return json(res, 401, { code: 'not-signed-in', error: 'Entra na tua conta para acessar os desafios.' });
      const wait = budgets.take(budget, initialUser.id) || (budget === 'invite' && addressOf ? budgets.take('address', addressOf(req)) : 0);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'Espera um pouco antes de tentar novamente.' }, { 'Retry-After': String(wait) });
      const isUpload = budget === 'upload';
      if (isUpload && Number(req.headers['content-length']) > MAX_JSON_UPLOAD) {
        return json(res, 413, { code: 'photo-size', error: 'Reduz a foto antes de enviar.' });
      }
      if (limit && Number(req.headers['content-length']) > limit) {
        return json(res, 413, { code: 'challenge-body-size', error: 'Reduza o tamanho do envio.' });
      }
      if (isUpload && uploads >= 4) {
        return json(res, 429, { code: 'uploads-busy', error: 'Há envios em andamento. Tenta de novo em alguns segundos.' }, { 'Retry-After': '5' });
      }
      if (isUpload) uploads++;
      try {
        const body = hasBody ? await readBody(req, limit ? { limit } : undefined) : null;
        const user = hasBody ? readSession(req) : initialUser;
        // The user may have signed out or lost access while the request body was still arriving.
        if (!user || user.id !== initialUser.id) return json(res, 401, { code: 'not-signed-in', error: 'Entra na tua conta para acessar os desafios.' });
        return await handle({ user, res, body, query: new URL(req.url, 'http://localhost').searchParams });
      } catch (error) {
        if (!(error instanceof ChallengeError)) throw error;
        return json(res, error.status, { code: error.code, error: error.message });
      } finally {
        if (isUpload) uploads--;
      }
    };
  }

  const person = id => ({ id, name: userById(id)?.name || '' });
  const alive = id => !!userById(id);
  const eligible = id => {
    const user = userById(id);
    return !!user && !user.disabled;
  };
  const viewerOf = (group, id) => memberView(group, id, eligible);
  const relationshipsFor = viewer => {
    const relationships = viewer.relationships();
    return relationships.blocked.length ? { ...relationships, blockedMembers: relationships.blocked.map(person) } : relationships;
  };
  function groupOf(id, uid) {
    const group = store.read().find(g => g.id === id);
    if (!group || !joined(group, uid) || !alive(group.organizerId)) throw notFound();
    return group;
  }
  function requireOrganizer(group, uid) {
    if (group.organizerId !== uid) throw forbidden();
  }
  function summary(group, uid) {
    const { id, title, rules, startDate, endDate, timeZone, organizerId, members, collectiveGoalDays, individualGoalDays, teams } = group;
    const today = dayAt(now(), timeZone);
    return {
      id, title, rules, startDate, endDate, timeZone, organizer: person(organizerId), isOrganizer: organizerId === uid,
      memberCount: members.filter(member => alive(member.userId)).length, today, phase: phase(group, today),
      ...(collectiveGoalDays === undefined ? {} : { collectiveGoalDays }),
      ...(individualGoalDays === undefined ? {} : { individualGoalDays }),
      ...(teams === undefined ? {} : { teamCount: teams.length })
    };
  }
  function makeInvite(endDate) {
    const code = token();
    // The rolling invite lasts up to a week. The local date is checked again when it is used.
    const expiresAt = Math.min(now() + 7 * DAY, isoDate(endDate) + 2 * DAY);
    return { code, expiresAt, record: { hash: digest(code), expiresAt } };
  }
  function fromInvite(code) {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code)) throw new ChallengeError(404, 'invite-invalid', 'Este convite está inválido ou expirou.');
    const hash = digest(code);
    const group = store.read().find(g => g.invite?.hash === hash);
    const organizer = group && userById(group.organizerId);
    if (!group || group.invite.expiresAt <= now() || !organizer || organizer.disabled || phase(group, dayAt(now(), group.timeZone)) === 'ended') {
      throw new ChallengeError(404, 'invite-invalid', 'Este convite está inválido ou expirou.');
    }
    return group;
  }
  function maybeJoin(group, uid) {
    if (joined(group, uid)) return group;
    if (group.members.length >= LIMITS.maxMembers) throw new ChallengeError(409, 'challenge-full', 'O desafio atingiu o limite de participantes.');
    if (store.read().filter(g => joined(g, uid)).length >= 30) throw new ChallengeError(409, 'membership-limit', 'Sai de um desafio antes de entrar em outro.');
    const next = { ...group, members: [...group.members, { userId: uid, joinedAt: now() }] };
    store.save(next);
    return next;
  }
  const isPrivateReader = (group, checkin, uid) => checkin.userId === uid || group.organizerId === uid;
  const canReadPhoto = (group, checkin, viewer) => viewer.canSeeMember(checkin.userId) &&
    (isPrivateReader(group, checkin, viewer.userId) || published(checkin));
  function sendPhoto(res, checkinId, expectedBytes) {
    const bytes = store.readPhoto(checkinId);
    if (!bytes || (expectedBytes !== undefined && bytes.length !== expectedBytes)) throw notFound();
    res.writeHead(200, {
      'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Disposition': 'inline; filename="check-in.png"'
    });
    res.end(bytes);
  }
  function viewCheckin(group, checkin, viewer) {
    const uid = viewer.userId;
    const { id, userId, day, createdAt, status, shareWithGroup, reason, workoutId } = checkin;
    const shared = visibleThread(checkin, viewer);
    return {
      id, user: person(userId), day, createdAt, status, shareWithGroup,
      ...(isPrivateReader(group, checkin, uid) && reason ? { reason } : {}),
      ...(userId === uid && workoutId ? { workoutId } : {}),
      ...(userId === uid && checkin.audienceLocked ? { audienceLocked: true } : {}),
      ...(shared && isDebutCheckin(group, checkin) ? { debut: true } : {}),
      ...(shared ? { social: socialView(checkin, viewer) } : {})
    };
  }
  function ownActivityFor(days, userId, timeZone) {
    const approvedDays = [...(days?.keys() ?? [])].sort();
    const linkedIds = new Set(approvedDays.map(day => days.get(day).workoutId).filter(Boolean));
    const linkedWorkouts = new Map();
    if (linkedIds.size) {
      const workouts = readState?.(userId)?.workouts;
      for (const workout of Array.isArray(workouts) ? workouts : []) {
        if (linkedIds.delete(workout?.id)) linkedWorkouts.set(workout.id, workout);
        if (!linkedIds.size) break;
      }
    }
    // Resolve against the current synced history so corrections and deletions take effect.
    // The check-in itself still counts if its workout has since been moved or removed.
    return approvedDays.map(day => ({ day, durationSeconds: durationOnDay(linkedWorkouts.get(days.get(day).workoutId), day, timeZone) }));
  }
  function collectiveReached(group, { days, removing } = {}) {
    if (group.collectiveGoalDays === undefined) return false;
    const members = group.members.filter(member => member.userId === removing || alive(member.userId));
    return groupStatsFor(members, days ?? approvedDays(group)).approvedCheckins >= group.collectiveGoalDays;
  }
  function trackCollectiveMilestone(previous, next, removing) {
    const milestone = previous.collectiveMilestone;
    if (milestone !== undefined) {
      if (!milestone?.recipients.includes(removing)) return next;
      return { ...next, collectiveMilestone: { ...milestone, recipients: milestone.recipients.filter(id => id !== removing) } };
    }
    // An untracked group already at its goal predates tracking. Remember that even if
    // today's mutation lowers its score, so a later approval cannot announce it again.
    if (collectiveReached(previous, { removing })) return { ...next, collectiveMilestone: null };
    if (!collectiveReached(next)) return next;
    return { ...next, collectiveMilestone: {
      createdAt: now(), recipients: next.members.map(member => member.userId).filter(eligible)
    } };
  }
  function ranking(members, days) {
    const board = members
      .map(({ userId, joinedAt }) => ({ user: person(userId), joinedAt, points: days.get(userId)?.size || 0 }))
      .sort((a, b) => b.points - a.points || a.joinedAt - b.joinedAt || a.user.id.localeCompare(b.user.id));
    return withSharedRank(board.map(({ user, points }) => ({ user, points })));
  }
  function teamBoards(teams, members, days, viewer) {
    if (!teams) return {};
    const rows = new Map(teams.map(({ id, name }) => [id, { team: { id, name }, points: 0, members: [] }]));
    const unassignedMembers = [];
    for (const member of members) {
      if (viewer.canSeeMember(member.userId)) {
        const roster = rows.get(member.teamId)?.members ?? unassignedMembers;
        roster.push(person(member.userId));
      }
      for (const { teamId } of days.get(member.userId)?.values() ?? []) {
        const row = rows.get(teamId);
        if (row) row.points++;
      }
    }
    return { teamRanking: withSharedRank([...rows.values()].sort((a, b) => b.points - a.points)), unassignedMembers };
  }
  function changeTeams(group, { operation, teamId, userId, name }) {
    const { teams, members, checkins } = group;
    if (!teams) throw new ChallengeError(409, 'challenge-teams-inactive', 'Este desafio é individual.');
    if (operation === 'create') {
      if (teams.length >= LIMITS.maxTeams) throw new ChallengeError(409, 'challenge-team-limit', `O desafio pode ter até ${LIMITS.maxTeams} equipes.`);
      return { ...group, teams: [...teams, { id: token(), name: teamName(name, teams) }] };
    }
    if (teamId !== null && !teams.some(team => team.id === teamId)) throw notFound();
    if (operation === 'assign') {
      if (!joined(group, userId) || !alive(userId)) throw notFound();
      return { ...group, members: members.map(member => member.userId === userId ? { ...member, teamId: teamId ?? undefined } : member) };
    }
    if (teamId === null) throw invalidTeam('Selecione a equipe.');
    if (operation === 'rename') {
      const nextName = teamName(name, teams, teamId);
      return { ...group, teams: teams.map(team => team.id === teamId ? { ...team, name: nextName } : team) };
    }
    if (teams.length <= 2 || members.some(member => member.teamId === teamId) || checkins.some(pic => pic.teamId === teamId)) {
      throw new ChallengeError(409, 'challenge-team-in-use', 'Para remover uma equipe, o desafio precisa manter pelo menos duas. A equipe deve estar vazia e sem histórico de check-ins.');
    }
    return { ...group, teams: teams.filter(team => team.id !== teamId) };
  }
  function goalProgress(goalDays, validDays) {
    return { completedDays: Math.min(goalDays, validDays), reached: validDays >= goalDays };
  }
  function goalProgressFor(challenge, groupDays, ownDays) {
    const { collectiveGoalDays, individualGoalDays } = challenge;
    const progress = {};
    if (collectiveGoalDays !== undefined) {
      progress.collectiveProgress = goalProgress(collectiveGoalDays, groupDays);
    }
    if (individualGoalDays !== undefined) {
      progress.individualProgress = goalProgress(individualGoalDays, ownDays);
    }
    return progress;
  }
  function openCheckin(group, id) {
    const checkin = group.checkins.find(pic => pic.id === id);
    if (!checkin || !alive(checkin.userId)) throw notFound();
    return checkin;
  }

  function socialEvent(event) {
    if (typeof onSocialEvent !== 'function') return;
    const failed = () => console.error('challenge social event handler failed');
    try { Promise.resolve(onSocialEvent({ ...event, createdAt: now() })).catch(failed); }
    catch { failed(); }
  }
  function publishIfChanged(group, previous, checkin) {
    if (firstNewsPublication(previous, checkin)) {
      socialEvent({ id: `checkin:${checkin.id}`, kind: 'checkin-approved', challengeId: group.id, checkinId: checkin.id,
        actorId: checkin.userId, ownerId: checkin.userId });
    }
  }
  function interaction(kind, group, checkin, actorId, commentId, { parentId, ownerId = checkin.userId } = {}) {
    const id = kind === 'reaction' ? `reaction:${checkin.id}:${actorId}` : `${kind}:${commentId}`;
    socialEvent({ id, kind, challengeId: group.id, checkinId: checkin.id, actorId, ownerId,
      ...(commentId ? { commentId } : {}), ...(parentId ? { parentId } : {}) });
  }
  function membershipRemoved(challengeId, actorId) {
    socialEvent({ id: `membership-removed:${token()}`, kind: 'membership-removed', challengeId, actorId });
  }
  function challengeRemoved(challengeId, actorId) {
    socialEvent({ id: `challenge-removed:${challengeId}`, kind: 'challenge-removed', challengeId, actorId });
  }
  function currentSocialGroup(challengeId, viewerId) {
    if (!on() || !eligible(viewerId)) return null;
    const group = store.read().find(entry => entry.id === challengeId);
    return group && alive(group.organizerId) && joined(group, viewerId) ? group : null;
  }
  function audienceFor(group, authorId) {
    const author = viewerOf(group, authorId);
    const followers = new Set((group.follows ?? []).filter(row => row.to === authorId).map(row => row.from));
    return group.members.flatMap(({ userId }) => userId !== authorId && author.canSeeMember(userId)
      ? [{ id: userId, following: followers.has(userId) }] : []);
  }
  function newsEpochBoundary(group, viewerId, authorId) {
    const joinedEpoch = group.members.find(member => member.userId === viewerId)?.newsJoinedEpoch ?? 0;
    const authorEpoch = group.members.find(member => member.userId === authorId)?.newsJoinedEpoch ?? 0;
    const pairEpoch = group.newsBlocks?.find(({ from, to }) =>
      (from === viewerId && to === authorId) || (from === authorId && to === viewerId))?.epoch ?? 0;
    return Math.max(joinedEpoch, authorEpoch, pairEpoch);
  }
  function noticeContext(group, { viewerId, actorIds, epoch }, openedAt) {
    const member = group.members.find(row => row.userId === viewerId);
    if (!Number.isSafeInteger(member?.joinedAt) || member.joinedAt < 0 || member.joinedAt > openedAt ||
        !Array.isArray(actorIds) || actorIds.length > LIMITS.maxMembers) return null;
    if (phase(group, dayAt(openedAt, group.timeZone)) !== 'open' ||
        phase(group, dayAt(openedAt + NOTICE_RETURN_WINDOW, group.timeZone)) !== 'open') return null;
    const currentEpoch = group.newsEpoch ?? 0;
    const boundary = epoch === undefined ? currentEpoch : epoch;
    if (!Number.isSafeInteger(boundary) || boundary < (member.newsJoinedEpoch ?? 0) || boundary > currentEpoch) return null;
    const viewer = viewerOf(group, viewerId);
    if (!viewer.canSeeMember(viewerId) ||
        !actorIds.every(id => viewer.canSeeMember(id) && boundary >= newsEpochBoundary(group, viewerId, id))) return null;
    return { joinedAt: member.joinedAt, epoch: boundary };
  }
  function canReadMilestone(group, viewerId) {
    return !!group?.collectiveMilestone?.recipients.includes(viewerId) && collectiveReached(group);
  }
  function challengeWeek(group, weekStart) {
    return weeklyWindow(group, dayAt(now(), group.timeZone), weekStart);
  }
  const social = {
    noticeReturnContext({ challengeId, viewerId, actorIds, epoch }) {
      const group = currentSocialGroup(challengeId, viewerId);
      return group ? noticeContext(group, { viewerId, actorIds, epoch }, now()) : null;
    },
    noticeCheckinAuthor({ challengeId, viewerId, checkinId }) {
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group) return null;
      const checkin = group.checkins.find(row => row.id === checkinId);
      return visibleThread(checkin, viewerOf(group, viewerId)) ? checkin.userId : null;
    },
    checkinReactions({ challengeId, viewerId, checkinIds }) {
      const reactions = new Map();
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group || !checkinIds.length) return reactions;
      const wanted = new Set(checkinIds);
      const viewer = viewerOf(group, viewerId);
      for (const checkin of group.checkins) {
        if (!wanted.has(checkin.id)) continue;
        const myReaction = quickReactionFor(checkin, viewer);
        if (myReaction !== undefined) reactions.set(checkin.id, myReaction);
      }
      return reactions;
    },
    conversationAudience(args) {
      return conversationAudience(currentSocialGroup(args.challengeId, args.authorId), args, viewerOf);
    },
    canSeeConversation(args) {
      return canSeeConversation(currentSocialGroup(args.challengeId, args.viewerId), args, viewerOf);
    },
    canSeePairNotice({ viewerId, event }) {
      if (event.ownerId !== viewerId) return false;
      const group = currentSocialGroup(event.challengeId, viewerId);
      return canSeePairEvent(group, { ...event, id: event.pairEventId }, { now: now(), viewerOf, dayAt, phase });
    },
    collectiveMilestones(challengeId) {
      if (!on()) return [];
      return store.read().flatMap(group => group.collectiveMilestone && alive(group.organizerId) &&
        (!challengeId || group.id === challengeId)
        ? [{ challengeId: group.id, createdAt: group.collectiveMilestone.createdAt, recipients: group.collectiveMilestone.recipients }] : []);
    },
    canSeeCollectiveMilestone({ challengeId, viewerId }) {
      return canReadMilestone(currentSocialGroup(challengeId, viewerId), viewerId);
    },
    canSee({ challengeId, viewerId, authorId, checkinId, commentId, parentId, reactionUserId, followingOnly, newsEpoch, conversationEpoch }) {
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group) return false;
      const viewer = viewerOf(group, viewerId);
      if (!viewer.canSeeMember(authorId)) return false;
      if (followingOnly && !(newsEpoch === undefined ? viewer.follows(authorId) : viewer.followedAtEpoch(authorId, newsEpoch))) return false;
      if (newsEpoch !== undefined && newsEpoch < newsEpochBoundary(group, viewerId, authorId)) return false;
      if (!checkinId) return !commentId && !parentId && !reactionUserId;
      const checkin = group.checkins.find(pic => pic.id === checkinId);
      if (!visibleThread(checkin, viewer)) return false;
      if (newsEpoch !== undefined && checkin.newsPublication === 'withdrawn') return false;
      if (commentId) {
        const comment = visibleComment(checkin, viewer, commentId);
        if (!comment || comment.userId !== authorId || comment.parentId !== parentId) return false;
        if (conversationEpoch !== undefined && (conversationEpoch > (group.newsEpoch ?? 0) || conversationEpoch < Math.max(
          newsEpochBoundary(group, viewerId, authorId), newsEpochBoundary(group, viewerId, checkin.userId)
        ))) return false;
        return !parentId || checkin.comments.some(parent => parent.id === parentId && parent.userId === viewerId);
      }
      if (reactionUserId) return reactionUserId === authorId && !!checkin.reactions?.some(row => row.userId === reactionUserId);
      return checkin.userId === authorId;
    },
    audience({ challengeId, authorId, followingOnly }) {
      const group = currentSocialGroup(challengeId, authorId);
      if (!group) return [];
      return audienceFor(group, authorId).filter(member => !followingOnly || member.following).map(member => member.id);
    },
    newsAudience({ challengeId, authorId, checkinId }) {
      const group = currentSocialGroup(challengeId, authorId);
      if (!group) return null;
      if (checkinId) {
        const checkin = group.checkins.find(pic => pic.id === checkinId);
        if (!published(checkin) || checkin.userId !== authorId || checkin.newsPublication === 'withdrawn') return null;
      }
      return { epoch: group.newsEpoch ?? 0, members: audienceFor(group, authorId) };
    },
    newsPeople({ challengeId, viewerId }) {
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group) return [];
      const viewer = viewerOf(group, viewerId);
      return group.members.filter(({ userId }) => userId !== viewerId && viewer.canSeeMember(userId))
        .map(({ userId }) => person(userId));
    },
    weeklyContext({ challengeId, viewerId, weekStart, includeCandidates = true }) {
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group) return null;
      const window = challengeWeek(group, weekStart);
      if (!window) return null;
      const result = { epoch: group.newsEpoch ?? 0, timeZone: group.timeZone,
        weekStart: window.weekStart, weekEnd: window.weekEnd, candidates: [] };
      if (!includeCandidates) return result;
      const viewer = viewerOf(group, viewerId);
      const { weeks, milestoneWeek } = weeklySources(group);
      const boundaries = new Map();
      for (const { checkin } of weeks.get(window.weekStart) ?? []) {
        const { userId: actorId, newsPublishedEpoch: epoch, newsPublication } = checkin;
        if (actorId === viewerId || epoch === undefined || newsPublication !== 'published' || !visibleThread(checkin, viewer)) continue;
        if (!boundaries.has(actorId)) boundaries.set(actorId, newsEpochBoundary(group, viewerId, actorId));
        if (epoch < boundaries.get(actorId)) continue;
        result.candidates.push({ kind: 'checkin-approved', actorId, epoch, followedAtPublication: viewer.followedAtEpoch(actorId, epoch) });
      }
      if (milestoneWeek === window.weekStart && group.collectiveMilestone.newsEpoch !== undefined && canReadMilestone(group, viewerId)) {
        result.candidates.push({ kind: 'collective-milestone', epoch: group.collectiveMilestone.newsEpoch });
      }
      return result;
    },
    context({ challengeId, viewerId, includeAchievements = true }) {
      const group = currentSocialGroup(challengeId, viewerId);
      if (!group) return null;
      const achievements = [];
      if (includeAchievements) {
        const days = approvedDays(group);
        const own = days.get(viewerId);
        const ownCount = own?.size ?? 0;
        for (const target of [7, 15, 30]) if (ownCount >= target) achievements.push(`days${target}`);
        const duration = ownActivityFor(own, viewerId, group.timeZone).reduce((ms, row) => ms + Math.round((row.durationSeconds ?? 0) * 1000), 0);
        if (duration >= 36_000_000) achievements.push('hours10');
        if (group.individualGoalDays !== undefined && ownCount >= group.individualGoalDays) achievements.push('individual-goal');
        if (collectiveReached(group, { days })) achievements.push('collective-goal');
      }
      return { id: group.id, title: group.title, timeZone: group.timeZone, achievements, epoch: group.newsEpoch ?? 0 };
    },
  };

  const routes = {
    ...createModerationRoutes({ requireAdmin, json, readBody, store, budgets, viewerOf, person, now, sendPhoto, interaction, audit }),
    ...createPairRoutes({ guard, json, store, groupOf, viewerOf, person, now, token, dayAt, phase, socialEvent }),
    ...createSocialRoutes({ guard, json, store, groupOf, openCheckin, requireOrganizer, viewerOf, canReadPhoto, person,
      notFound, now, token, text, viewCheckin, relationshipsFor, publishIfChanged, interaction, onNoticeBlock, requirePublicationRules }),
    'GET /api/challenges': guard('read', ({ user, res }) => json(res, 200, {
      challenges: store.read().filter(g => joined(g, user.id) && alive(g.organizerId)).map(g => summary(g, user.id)), limits: LIMITS
    })),
    'GET /api/challenges/weekly': guard('read', ({ user, res, query }) => {
      const group = currentSocialGroup(query.get('id'), user.id);
      if (!group) throw notFound();
      const window = challengeWeek(group, query.get('weekStart'));
      if (!window) throw new ChallengeError(400, 'challenge-week', 'Escolha uma segunda-feira dentro do período disponível.');
      const cursor = readWeeklyCursor(query.getAll('cursor'), group.id, window.weekStart);
      const { weeks, milestoneWeek } = weeklySources(group);
      const visibleMilestoneWeek = milestoneWeek && canReadMilestone(group, user.id) ? milestoneWeek : null;
      return json(res, 200, weeklyProjection({ group, viewer: viewerOf(group, user.id), window, weeks,
        milestoneWeek: visibleMilestoneWeek, person, cursor }));
    }),
    'GET /api/challenges/detail': guard('read', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      const offset = pageOffset(query);
      const filter = query.get('feed') ?? 'all';
      if (!['all', 'following'].includes(filter)) throw new ChallengeError(400, 'challenge-feed', 'Escolha um filtro válido para a atividade.');
      const challenge = summary(group, user.id);
      const viewer = viewerOf(group, user.id);
      const feed = group.checkins.filter(checkin => filter === 'following'
        ? visibleThread(checkin, viewer) && viewer.follows(checkin.userId) : canReadPhoto(group, checkin, viewer)).reverse();
      const checkins = feed.slice(offset, offset + FEED_PAGE).map(checkin => viewCheckin(group, checkin, viewer));
      const ownTodayStatus = group.checkins.find(pic => pic.userId === user.id && pic.day === challenge.today)?.status ?? null;
      const members = group.members.filter(member => alive(member.userId));
      const days = approvedDays(group);
      const ownDays = days.get(user.id);
      // Self-reported effort is part of the signed-in author's own approved activity.
      const ownApprovedActivity = ownActivityFor(ownDays, user.id, challenge.timeZone).map(row => {
        const { perceivedEffort } = ownDays.get(row.day);
        return isPerceivedEffort(perceivedEffort) ? { ...row, perceivedEffort } : row;
      });
      const ownApprovedDays = ownApprovedActivity.map(({ day }) => day);
      const groupStats = groupStatsFor(members, days);
      const board = ranking(members, days);
      return json(res, 200, { challenge, ranking: board.filter(row => viewer.canSeeMember(row.user.id)),
        checkins, ownTodayStatus, ownApprovedDays, ownApprovedActivity, groupStats,
        relationships: relationshipsFor(viewer), pairsEnabled: true,
        ...(typeof onSocialEvent === 'function' ? { activityAlerts: true } : {}),
        nextOffset: offset + FEED_PAGE < feed.length ? offset + FEED_PAGE : null,
        ...goalProgressFor(challenge, groupStats.approvedCheckins, ownApprovedDays.length),
        ...teamBoards(group.teams, members, days, viewer) });
    }),
    'POST /api/challenges': guard('write', ({ user, res, body }) => {
      const all = store.read();
      if (all.length >= 200 || all.filter(g => g.organizerId === user.id).length >= 12 || all.filter(g => joined(g, user.id)).length >= 30) {
        throw new ChallengeError(409, 'challenge-limit', 'O limite de desafios foi atingido.');
      }
      const title = text(body.title, 80);
      const rules = text(body.rules, 2000);
      const timeZone = normalizeZone(body.timeZone);
      const { startDate, endDate, collectiveGoalDays, individualGoalDays } = body;
      const duration = inclusiveDays(body);
      if (duration < 1 || duration > LIMITS.maxDays || endDate < dayAt(now(), timeZone)) {
        throw new ChallengeError(400, 'challenge-date', `Escolhe um período de até ${LIMITS.maxDays} dias que ainda não tenha terminado.`);
      }
      const maxCollectiveDays = duration * LIMITS.maxMembers;
      if (collectiveGoalDays !== undefined && (!Number.isSafeInteger(collectiveGoalDays) || collectiveGoalDays < 1 || collectiveGoalDays > maxCollectiveDays)) {
        throw new ChallengeError(400, 'challenge-collective-goal', `Define uma meta coletiva inteira entre 1 e ${maxCollectiveDays} dias válidos.`);
      }
      if (individualGoalDays !== undefined) validateIndividualGoal(individualGoalDays, collectiveGoalDays, duration);
      const teams = initialTeams(body.teamNames);
      if (!requirePublicationRules(user, res)) return;
      const invite = makeInvite(endDate);
      const group = { id: token(), title, rules, timeZone, startDate, endDate, organizerId: user.id,
        members: [{ userId: user.id, joinedAt: now() }], checkins: [], invite: invite.record,
        ...(collectiveGoalDays === undefined ? {} : { collectiveGoalDays }),
        ...(individualGoalDays === undefined ? {} : { individualGoalDays }),
        ...(teams === undefined ? {} : { teams }) };
      store.save(group);
      return json(res, 201, { challenge: summary(group, user.id), invite: { code: invite.code, expiresAt: invite.expiresAt } });
    }, { body: true }),
    'PATCH /api/challenges/teams': guard('write', ({ user, res, body }) => {
      if (!validTeamChange(body)) throw invalidTeam('Confira os dados da alteração da equipe.');
      const group = groupOf(body.id, user.id);
      requireOrganizer(group, user.id);
      if (phase(group, dayAt(now(), group.timeZone)) === 'ended') throw ended();
      const next = changeTeams(group, body);
      if ((body.operation === 'create' || body.operation === 'rename') && !requirePublicationRules(user, res)) return;
      store.save(next);
      return json(res, 200, { challenge: summary(next, user.id) });
    }, { body: true }),
    'PATCH /api/challenges/individual-goal': guard('write', ({ user, res, body }) => {
      if (!body || !Object.hasOwn(body, 'id') || typeof body.id !== 'string' ||
        !Object.hasOwn(body, 'individualGoalDays') || Object.keys(body).length !== 2) {
        throw new ChallengeError(400, 'challenge-individual-goal', 'Informa o desafio e o novo alvo individual, ou remove o alvo existente.');
      }
      const group = groupOf(body.id, user.id);
      requireOrganizer(group, user.id);
      if (phase(group, dayAt(now(), group.timeZone)) === 'ended') throw ended();
      const { individualGoalDays } = body;
      validateIndividualGoal(individualGoalDays, group.collectiveGoalDays, inclusiveDays(group), true);
      const next = { ...group };
      if (individualGoalDays === null) delete next.individualGoalDays;
      else next.individualGoalDays = individualGoalDays;
      if (next.individualGoalDays !== group.individualGoalDays) store.save(next);
      return json(res, 200, { challenge: summary(next, user.id) });
    }, { body: true }),
    'POST /api/challenges/invite': guard('write', ({ user, res, body }) => {
      const group = groupOf(body.id, user.id);
      requireOrganizer(group, user.id);
      if (phase(group, dayAt(now(), group.timeZone)) === 'ended') throw ended();
      const invite = makeInvite(group.endDate);
      store.save({ ...group, invite: invite.record });
      return json(res, 200, { invite: { code: invite.code, expiresAt: invite.expiresAt } });
    }, { body: true }),
    'POST /api/challenges/preview': guard('invite', ({ user, res, body }) => json(res, 200, {
      challenge: summary(fromInvite(body.code), user.id)
    }), { body: true }),
    'POST /api/challenges/join': guard('invite', ({ user, res, body }) => json(res, 200, {
      challenge: summary(maybeJoin(fromInvite(body.code), user.id), user.id)
    }), { body: true }),
    'POST /api/challenges/checkin': guard('upload', ({ user, res, body }) => {
      const group = groupOf(body.id, user.id);
      const createdAt = now();
      const day = dayAt(createdAt, group.timeZone);
      if (day > group.endDate) throw ended();
      if (day < group.startDate) throw new ChallengeError(409, 'challenge-upcoming', 'Este desafio ainda não começou.');
      if (typeof body.shareWithGroup !== 'boolean') throw new ChallengeError(400, 'challenge-photo-audience', 'Escolhe quem pode ver a foto.');
      const { perceivedEffort } = body;
      if (Object.hasOwn(body, 'perceivedEffort') && !isPerceivedEffort(perceivedEffort)) {
        throw new ChallengeError(400, 'challenge-perceived-effort', 'Informe um esforço percebido de 1 a 5, usando um número inteiro.');
      }
      const existing = group.checkins.find(pic => pic.userId === user.id && pic.day === day);
      if (existing && existing.status !== 'rejected') throw new ChallengeError(409, 'already-checked-in', 'Já há um check-in deste dia.');
      const workoutId = body.workoutId == null ? null : checkWorkout(body.workoutId, readState?.(user.id), day, group.timeZone);
      if (!requirePublicationRules(user, res)) return;
      const data = cleanPhoto(body.photo);
      const teamId = group.members.find(member => member.userId === user.id).teamId;
      const checkin = { id: token(), userId: user.id, day, createdAt, status: 'pending', shareWithGroup: body.shareWithGroup,
        bytes: data.length, ...(workoutId ? { workoutId } : {}), ...(teamId ? { teamId } : {}),
        ...(perceivedEffort !== undefined ? { perceivedEffort } : {}) };
      const next = { ...group, checkins: [...group.checkins.filter(pic => pic !== existing), checkin] };
      store.savePhoto(next, checkin, data);
      return json(res, 201, { checkin: viewCheckin(next, checkin, viewerOf(next, user.id)) });
    }, { body: true }),
    'GET /api/challenges/photo': guard('photo', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      const checkin = openCheckin(group, query.get('checkinId'));
      if (!canReadPhoto(group, checkin, viewerOf(group, user.id))) throw notFound();
      return sendPhoto(res, checkin.id);
    }),
    'POST /api/challenges/review': guard('write', ({ user, res, body }) => {
      const group = groupOf(body.id, user.id);
      requireOrganizer(group, user.id);
      const checkin = openCheckin(group, body.checkinId);
      const viewer = viewerOf(group, user.id);
      if (!viewer.canSeeMember(checkin.userId)) throw notFound();
      if (!['approved', 'rejected'].includes(body.status)) throw new ChallengeError(400, 'challenge-review-status', 'Escolhe aprovar ou rejeitar o check-in.');
      const reason = body.status === 'rejected' ? text(body.reason, 240) : null;
      if (checkin.status === body.status && (checkin.reason ?? null) === reason) {
        return json(res, 200, { checkin: viewCheckin(group, checkin, viewer) });
      }
      let next = { ...checkin, status: body.status, reason };
      if (!published(next)) next = dropInteractions(next);
      const updated = trackCollectiveMilestone(group, withCheckin(group, next));
      const saved = store.save(updated);
      publishIfChanged(saved, checkin, next);
      if (group.collectiveMilestone === undefined && updated.collectiveMilestone) {
        socialEvent({ id: `collective-milestone:${group.id}`, kind: 'collective-milestone', challengeId: group.id });
      }
      return json(res, 200, { checkin: viewCheckin(saved, next, viewer) });
    }, { body: true }),
    'POST /api/challenges/withdraw': guard('write', ({ user, res, body }) => {
      const group = groupOf(body.id, user.id);
      const checkin = openCheckin(group, body.checkinId);
      if (checkin.userId !== user.id) throw notFound();
      store.save(trackCollectiveMilestone(group, { ...group, checkins: group.checkins.filter(pic => pic.id !== checkin.id) }));
      return json(res, 200, { ok: true });
    }, { body: true }),
    'POST /api/challenges/leave': guard('write', ({ user, res, body }) => {
      const group = groupOf(body.id, user.id);
      if (group.organizerId === user.id) throw new ChallengeError(409, 'organizer-cannot-leave', 'Para sair, exclui o desafio que organizas.');
      store.save(trackCollectiveMilestone(group, withoutMember(group, user.id), user.id));
      membershipRemoved(group.id, user.id);
      return json(res, 200, { ok: true });
    }, { body: true }),
    'DELETE /api/challenges': guard('write', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      requireOrganizer(group, user.id);
      store.remove(group.id);
      challengeRemoved(group.id, user.id);
      return json(res, 200, { ok: true });
    })
  };

  function removeUser(userId) {
    // Account removal clears the user table before this is called. Include their old
    // score when recognizing a legacy milestone, then revoke the notice snapshot.
    const options = { cleanPhotos: false };
    for (const group of store.read(options)) {
      if (group.organizerId === userId || !joined(group, userId)) continue;
      const tracked = trackCollectiveMilestone(group, group, userId);
      if (tracked !== group) store.save(tracked);
    }
    for (const { id, challengeRemoved: removed } of store.removeUser(userId, options)) {
      if (removed) challengeRemoved(id, userId);
      else membershipRemoved(id, userId);
    }
    // The committed groups are the source of truth on retries. Emit membership changes from
    // that commit once, then retry a failed orphan unlink without replaying their events.
    store.cleanRemovedPhotos();
  }

  const metrics = newsMutes => summarizeChallengeMetrics(store.read(), {
    generatedAt: now(), alive, viewerOf, newsMutes,
    isEnded: (group, at) => phase(group, dayAt(at, group.timeZone)) === 'ended',
  });

  function noticeReturnMetrics(noticeReturns) {
    if (!on()) return null;
    const groups = new Map(store.read().filter(group => alive(group.organizerId)).map(group => [group.id, group]));
    const counts = new Map();
    return noticeReturns.report(({ challengeId, userId, joinedAt, epoch, actorIds, openedAt }) => {
      const group = groups.get(challengeId);
      if (!group || noticeContext(group, { viewerId: userId, actorIds, epoch }, openedAt)?.joinedAt !== joinedAt) return null;
      if (!counts.has(challengeId)) {
        counts.set(challengeId, new Set(group.members.map(({ userId }) => userId).filter(eligible)).size);
      }
      const end = openedAt + NOTICE_RETURN_WINDOW;
      return {
        activeAccounts: counts.get(challengeId),
        returned: group.checkins.some(row => row.userId === userId && row.status === 'approved' &&
          Number.isSafeInteger(row.createdAt) && row.createdAt > openedAt && row.createdAt <= end),
      };
    });
  }

  return { routes, social, removeUser, metrics, noticeReturnMetrics, stop: budgets.stop };
}
