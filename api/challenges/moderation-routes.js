import { ChallengeError, LIMITS } from './limits.js';
import { moderationTarget, resolveModeration } from './moderation-state.js';
import { deleteComment, dropInteractions, reserveEntry } from './social.js';
import { announceComment, pageOffset, withCheckin } from './social-routes.js';

const PAGE = 25;
const ACTIONS = new Set(['approve', 'hide', 'dismiss']);
const unavailable = () => new ChallengeError(404, 'challenge-moderation-unavailable', 'Caso de moderação indisponível.');
const invalidAction = () => new ChallengeError(409, 'challenge-moderation-action', 'A ação não está disponível para este caso.');

const canShowPhoto = checkin => Number.isSafeInteger(checkin?.bytes) && checkin.bytes > 0 && checkin.bytes <= LIMITS.photoBytes;

export function createModerationRoutes({ requireAdmin, json, readBody, store, budgets, viewerOf, person, now, sendPhoto, interaction, audit }) {
  if (typeof requireAdmin !== 'function') return {};

  function adminGuard(budget, handle, hasBody = false) {
    return async (req, res) => {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const wait = budgets.take(budget, admin.id);
      if (wait) return json(res, 429, { code: 'rate-limited', error: 'Aguarde para tentar novamente.' }, { 'Retry-After': String(wait) });
      try {
        const body = hasBody ? await readBody(req, { limit: 4096 }) : null;
        if (hasBody) {
          const current = requireAdmin(req, res);
          if (!current) return;
          if (current.id !== admin.id) return json(res, 401, { code: 'not-signed-in', error: 'A sessão mudou.' });
        }
        const query = new URL(req.url, 'http://localhost').searchParams;
        return handle({ req, res, query, body, admin });
      } catch (error) {
        if (!(error instanceof ChallengeError)) throw error;
        return json(res, error.status, { code: error.code, error: error.message });
      }
    };
  }

  function caseFor(challengeId, id) {
    const group = store.read().find(row => row.id === challengeId);
    const entry = group?.moderationCases?.find(row => row.id === id);
    if (!entry) throw unavailable();
    return { group, entry };
  }

  function targetFor(group, entry, checkins) {
    if (!viewerOf(group, group.organizerId).canSeeMember(group.organizerId)) return null;
    return moderationTarget(group, entry, viewerOf, checkins ?? new Map(group.checkins.map(row => [row.id, row])));
  }

  function approve(group, entry, { checkin, parent }) {
    reserveEntry(group, checkin, 'comments');
    const comment = { id: entry.id, userId: entry.targetUserId, text: entry.text, createdAt: now(),
      ...(entry.requested ? { requested: true } : {}), ...(parent ? { parentId: parent.id } : {}) };
    const next = { ...checkin, comments: [...(checkin.comments ?? []), comment] };
    const saved = store.save(resolveModeration(withCheckin(group, next), entry, 'approve'));
    announceComment(interaction, saved, next, comment, parent);
  }

  function dismiss(group, entry) {
    let next = group;
    if (entry.kind === 'screened-comment' && entry.requested) {
      const checkin = group.checkins.find(row => row.id === entry.checkinId);
      if (checkin) next = withCheckin(group, { ...checkin,
        commentTombstones: [...(checkin.commentTombstones ?? []), { id: entry.id, userId: entry.targetUserId }] });
    }
    store.save(resolveModeration(next, entry, 'dismiss'));
  }

  return {
    'GET /api/admin/challenges/moderation': adminGuard('read', ({ res, query }) => {
      const offset = pageOffset(query);
      const pending = store.read().flatMap(group => (group.moderationCases ?? []).flatMap(entry => entry.resolution === undefined ? [{ group, entry }] : []));
      pending.sort((a, b) => b.entry.createdAt - a.entry.createdAt || a.entry.id.localeCompare(b.entry.id));
      const mediaByGroup = new Map();
      const items = [];
      let seen = 0;
      for (const { group, entry } of pending) {
        if (!mediaByGroup.has(group.id)) mediaByGroup.set(group.id, new Map(group.checkins.map(row => [row.id, row])));
        const target = targetFor(group, entry, mediaByGroup.get(group.id));
        if (!target || seen++ < offset) continue;
        if (items.length === PAGE) return json(res, 200, { items, nextOffset: offset + PAGE });
        const { id, kind, reason, createdAt, targetUserId } = entry;
        const text = kind === 'screened-comment' ? entry.text : target.comment?.text;
        items.push({ id, challengeId: group.id, challengeTitle: group.title, kind, reason, createdAt, author: person(targetUserId),
          ...(text === undefined ? {} : { text }),
          ...(kind === 'checkin' && canShowPhoto(target.checkin) ? { canViewPhoto: true, photoBytes: target.checkin.bytes } : {}) });
      }
      return json(res, 200, { items, nextOffset: null });
    }),
    'GET /api/admin/challenges/moderation/photo': adminGuard('photo', ({ res, query }) => {
      const { group, entry } = caseFor(query.get('challengeId'), query.get('id'));
      if (entry.kind !== 'checkin' || entry.resolution !== undefined) throw unavailable();
      const target = targetFor(group, entry);
      if (!canShowPhoto(target?.checkin)) throw unavailable();
      return sendPhoto(res, target.checkin.id, target.checkin.bytes);
    }),
    'POST /api/admin/challenges/moderation': adminGuard('write', ({ req, res, body, admin }) => {
      if (!body || Object.keys(body).length !== 3 || typeof body.id !== 'string' || typeof body.challengeId !== 'string' || !ACTIONS.has(body.action)) {
        throw new ChallengeError(400, 'challenge-moderation-action', 'Confira os dados da ação de moderação.');
      }
      const { group, entry } = caseFor(body.challengeId, body.id);
      const { action } = body;
      if (entry.resolution === action) return json(res, 200, { ok: true });
      if (entry.resolution !== undefined) throw unavailable();
      if (action === 'dismiss') dismiss(group, entry);
      else {
        const target = targetFor(group, entry);
        if (!target) throw unavailable();
        if (action === 'approve' && entry.kind === 'screened-comment') approve(group, entry, target);
        else if (action === 'hide' && (entry.kind === 'checkin' || entry.kind === 'comment')) {
          const next = target.comment ? deleteComment(target.checkin, target.comment)
            : dropInteractions({ ...target.checkin, shareWithGroup: false, audienceLocked: true });
          store.save(resolveModeration(withCheckin(group, next), entry, 'hide'));
        } else throw invalidAction();
      }
      audit?.(req, `challenges.moderation.${action}`, { user: admin, msg: `${entry.kind} ${entry.id}` });
      return json(res, 200, { ok: true });
    }, true),
  };
}
