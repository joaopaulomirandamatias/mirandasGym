import { ChallengeError, LIMITS } from './limits.js';
import { screenComment } from './comment-screening.js';
import { recordModeration, resolveModeration } from './moderation-state.js';
import { withoutPairsBetween } from './pair-routes.js';
import {
  changeRelationship, commentKey, conversationSubscription, deleteComment, dropInteractions, published, reactions, relationshipOperations,
  reportReasons, reserveEntry, setConversationFollowing, socialView, trimDismissedReports, visibleComment, visibleComments, visibleThread,
} from './social.js';

const PAGE = 20;
const jsonBody = { body: true, limit: 4096 };
const invalid = (code, error) => new ChallengeError(400, code, error);
const validRequestId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(id);

export function pageOffset(query) {
  const offset = Number(query.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('challenge-offset', 'Página inválida.');
  return offset;
}

function page(rows, offset) {
  return { items: rows.slice(offset, offset + PAGE), nextOffset: offset + PAGE < rows.length ? offset + PAGE : null };
}

export function withCheckin(group, checkin) {
  return { ...group, checkins: group.checkins.map(pic => pic.id === checkin.id ? checkin : pic) };
}

export function announceComment(interaction, group, checkin, comment, parent) {
  if (!parent) interaction('comment', group, checkin, comment.userId, comment.id);
  else if (parent.userId !== comment.userId || checkin.conversationFollowers?.some(entry => entry.userId !== comment.userId)) {
    interaction('reply', group, checkin, comment.userId, comment.id, { parentId: parent.id, ownerId: parent.userId });
  }
}

export function createSocialRoutes({ guard, json, store, groupOf, openCheckin, requireOrganizer, viewerOf, canReadPhoto, person,
  notFound, now, token, text, viewCheckin, relationshipsFor, publishIfChanged, interaction, onNoticeBlock, requirePublicationRules = () => true }) {
  const commentView = ({ id, userId, text, createdAt, parentId }) => ({ id, user: person(userId), text, createdAt,
    ...(parentId ? { parentId } : {}) });

  function openThread(group, id, viewer) {
    const checkin = openCheckin(group, id);
    if (!visibleThread(checkin, viewer)) throw notFound();
    return checkin;
  }

  function reportedItems(group, includeDismissed = false) {
    const items = [];
    for (const checkin of group.checkins) {
      if (!checkin.reports?.length || !published(checkin)) continue;
      for (const report of checkin.reports) {
        if (!includeDismissed && report.dismissed) continue;
        const comment = report.commentId && checkin.comments?.find(row => row.id === report.commentId);
        if (report.commentId && !comment) continue;
        if ((comment?.userId ?? checkin.userId) === group.organizerId) continue;
        items.push({ checkin, report, comment });
      }
    }
    return items;
  }

  function reportToTeam(group, reporterId, targetUserId, reason, kind, { checkinId, commentId } = {}) {
    if (reporterId === targetUserId) throw notFound();
    const recorded = group.moderationCases?.some(row => row.kind === kind && row.reporterId === reporterId &&
      row.targetUserId === targetUserId && row.checkinId === checkinId && row.commentId === commentId);
    if (recorded) return;
    store.save(recordModeration(group, { id: token(), kind, reason, reporterId, targetUserId, createdAt: now(),
      ...(checkinId ? { checkinId } : {}), ...(commentId ? { commentId } : {}) }));
  }

  return {
    'GET /api/challenges/checkin': guard('read', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      const checkin = openCheckin(group, query.get('checkinId'));
      const viewer = viewerOf(group, user.id);
      if (!canReadPhoto(group, checkin, viewer)) throw notFound();
      return json(res, 200, { checkin: viewCheckin(group, checkin, viewer) });
    }),
    'PATCH /api/challenges/audience': guard('relationship', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const checkin = openCheckin(group, body.checkinId);
      if (checkin.userId !== user.id) throw notFound();
      if (typeof body.shareWithGroup !== 'boolean') throw invalid('challenge-photo-audience', 'Escolha quem pode ver a foto.');
      if (body.shareWithGroup && checkin.audienceLocked) throw new ChallengeError(409, 'challenge-audience-locked', 'A organização ocultou esta publicação.');
      let next = checkin;
      let updated = group;
      if (checkin.shareWithGroup !== body.shareWithGroup) {
        if (body.shareWithGroup && !requirePublicationRules(user, res)) return;
        next = { ...checkin, shareWithGroup: body.shareWithGroup };
        if (!next.shareWithGroup) next = dropInteractions(next);
        updated = store.save(withCheckin(group, next));
        next = openCheckin(updated, checkin.id);
        publishIfChanged(updated, checkin, next);
      }
      return json(res, 200, { checkin: viewCheckin(updated, next, viewerOf(updated, user.id)) });
    }, jsonBody),
    'POST /api/challenges/relationship': guard('relationship', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const { operation, userId } = body;
      if (!relationshipOperations.includes(operation) || typeof userId !== 'string' || userId === user.id) {
        throw invalid('challenge-relationship', 'Escolha outro participante e uma ação válida.');
      }
      const viewer = viewerOf(group, user.id);
      if (!group.members.some(member => member.userId === userId) || (operation === 'follow' && !viewer.canSeeMember(userId))) throw notFound();
      const changed = changeRelationship(group, user.id, userId, operation);
      const next = operation === 'block' ? withoutPairsBetween(changed, user.id, userId) : changed;
      if (next !== group) {
        store.save(next);
        if (operation === 'block' && changed !== group) onNoticeBlock?.(group.id, user.id, userId);
      }
      return json(res, 200, { relationships: relationshipsFor(viewerOf(next, user.id)) });
    }, jsonBody),
    'POST /api/challenges/reaction': guard('reaction', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const viewer = viewerOf(group, user.id);
      const checkin = openThread(group, body.checkinId, viewer);
      const { reaction, onlyIfAbsent } = body;
      if (reaction !== null && !reactions.includes(reaction)) throw invalid('challenge-reaction', 'Escolha um incentivo válido.');
      if (onlyIfAbsent !== undefined && (onlyIfAbsent !== true || reaction !== 'cheer')) {
        throw invalid('challenge-reaction-mode', 'Manter a reação anterior só é possível pelo atalho Boa!');
      }
      if (onlyIfAbsent && checkin.userId === user.id) throw notFound();
      const previous = (checkin.reactions ?? []).find(row => row.userId === user.id);
      if ((onlyIfAbsent && previous) || (previous?.reaction ?? null) === reaction) {
        return json(res, 200, { social: socialView(checkin, viewer) });
      }
      if (!previous && reaction !== null) reserveEntry(group, checkin, 'reactions');
      const updated = (checkin.reactions ?? []).filter(row => row !== previous);
      if (reaction !== null) updated.push({ userId: user.id, reaction });
      const next = { ...checkin, reactions: updated };
      store.save(withCheckin(group, next));
      if (reaction !== null) interaction('reaction', group, next, user.id);
      return json(res, 200, { social: socialView(next, viewer) });
    }, jsonBody),
    'GET /api/challenges/comments': guard('read', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      const viewer = viewerOf(group, user.id);
      const checkin = openThread(group, query.get('checkinId'), viewer);
      const { items, nextOffset } = page(visibleComments(checkin, viewer), pageOffset(query));
      return json(res, 200, { comments: items.map(commentView), nextOffset,
        followingConversation: !!conversationSubscription(checkin, user.id) });
    }),
    'PATCH /api/challenges/conversation': guard('relationship', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const viewer = viewerOf(group, user.id);
      const checkin = openThread(group, body.checkinId, viewer);
      const { following } = body;
      if (typeof following !== 'boolean' || Object.keys(body).some(key => !['id', 'checkinId', 'following'].includes(key))) {
        throw invalid('challenge-conversation', 'Escolha se quer acompanhar esta conversa.');
      }
      const next = setConversationFollowing(group, checkin, user.id, following, token);
      if (next !== checkin) store.save(withCheckin(group, next));
      return json(res, 200, { followingConversation: !!conversationSubscription(next, user.id) });
    }, jsonBody),
    'POST /api/challenges/comment': guard('comment', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const viewer = viewerOf(group, user.id);
      const checkin = openThread(group, body.checkinId, viewer);
      const { requestId, parentId } = body;
      if ((parentId !== undefined || requestId !== undefined) && !validRequestId(requestId)) {
        throw invalid('challenge-comment-request', 'O identificador do comentário é inválido.');
      }
      let parent;
      if (parentId !== undefined) {
        if (typeof parentId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(parentId)) throw invalid('challenge-comment-parent', 'Escolha um comentário válido.');
        parent = visibleComment(checkin, viewer, parentId);
        if (!parent) throw new ChallengeError(404, 'challenge-comment-parent', 'Este comentário não está disponível.');
        if (parent.parentId !== undefined) throw invalid('challenge-comment-depth', 'Responda diretamente ao comentário original.');
      }
      const content = text(body.text, LIMITS.maxCommentLength);
      const id = requestId ? commentKey(checkin.id, user.id, requestId) : token();
      const previous = checkin.comments?.find(comment => comment.id === id && comment.userId === user.id);
      if (previous?.text === content && previous.parentId === parentId) {
        return json(res, 200, { comment: commentView(previous), commentCount: visibleComments(checkin, viewer).length });
      }
      if (previous || checkin.commentTombstones?.some(comment => comment.id === id && comment.userId === user.id)) {
        throw new ChallengeError(409, 'challenge-comment-request', 'Este envio de comentário já foi usado.');
      }
      const queued = group.moderationCases?.find(row => row.kind === 'screened-comment' && row.targetUserId === user.id &&
        row.checkinId === checkin.id && (requestId ? row.id === id : row.resolution === undefined && row.text === content && row.parentId === parentId));
      if (queued) {
        if (queued.resolution === undefined && queued.text === content && queued.parentId === parentId) {
          return json(res, 202, { moderation: 'pending' });
        }
        throw new ChallengeError(409, 'challenge-comment-request', 'Este envio de comentário já foi usado.');
      }
      if (!requirePublicationRules(user, res)) return;
      reserveEntry(group, checkin, 'comments');
      const screened = screenComment(content);
      if (screened) {
        store.save(recordModeration(group, { id, kind: 'screened-comment', reason: screened, targetUserId: user.id, checkinId: checkin.id,
          text: content, createdAt: now(), ...(requestId ? { requested: true } : {}), ...(parentId ? { parentId } : {}) }));
        return json(res, 202, { moderation: 'pending' });
      }
      const comment = { id, userId: user.id, text: content, createdAt: now(), ...(requestId ? { requested: true } : {}),
        ...(parentId ? { parentId } : {}) };
      const next = { ...checkin, comments: [...(checkin.comments ?? []), comment] };
      store.save(withCheckin(group, next));
      announceComment(interaction, group, next, comment, parent);
      return json(res, 201, { comment: commentView(comment), commentCount: visibleComments(next, viewer).length });
    }, jsonBody),
    'DELETE /api/challenges/comment': guard('comment', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      const viewer = viewerOf(group, user.id);
      const checkin = openCheckin(group, query.get('checkinId'));
      const comment = checkin.comments?.find(row => row.id === query.get('commentId') && row.userId === user.id);
      // Deletion remains a privacy control if the post's author since blocked the commenter.
      // The response is a fixed acknowledgement whether or not this caller owned a comment.
      const canRead = visibleThread(checkin, viewer);
      let next = checkin;
      if (comment) {
        next = deleteComment(checkin, comment);
        store.save(withCheckin(group, next));
      } else {
        const pending = group.moderationCases?.find(row => row.id === query.get('commentId') && row.kind === 'screened-comment' &&
          row.checkinId === checkin.id && row.targetUserId === user.id && row.resolution === undefined);
        if (pending) {
          if (pending.requested) next = { ...checkin, commentTombstones: [...(checkin.commentTombstones ?? []), { id: pending.id, userId: user.id }] };
          store.save(resolveModeration(withCheckin(group, next), pending, 'dismiss'));
        } else if (!canRead) throw notFound();
      }
      return json(res, 200, { ok: true, ...(canRead ? { commentCount: visibleComments(next, viewer).length } : {}) });
    }),
    'POST /api/challenges/report': guard('report', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      const viewer = viewerOf(group, user.id);
      if (!reportReasons.includes(body.reason)) throw invalid('challenge-report', 'Escolha um motivo para a denúncia.');
      if (Object.hasOwn(body, 'targetUserId')) {
        const { targetUserId } = body;
        if (Object.keys(body).some(key => !['id', 'targetUserId', 'reason'].includes(key))) throw invalid('challenge-report', 'Escolha o participante a denunciar.');
        const ownBlock = viewer.relationships().blocked.includes(targetUserId);
        if ((!viewer.canSeeMember(targetUserId) && !ownBlock) || !viewerOf(group, targetUserId).canSeeMember(targetUserId)) throw notFound();
        reportToTeam(group, user.id, targetUserId, body.reason, 'member');
        return json(res, 200, { ok: true, destination: 'team' });
      }
      const checkin = openThread(group, body.checkinId, viewer);
      if (body.toTeam !== undefined && typeof body.toTeam !== 'boolean') throw invalid('challenge-report', 'Escolha um destino válido para a denúncia.');
      const commentId = body.commentId ?? undefined;
      const comment = commentId !== undefined && visibleComment(checkin, viewer, commentId);
      if (commentId !== undefined && !comment) throw notFound();
      const targetUserId = comment ? comment.userId : checkin.userId;
      if (body.toTeam === true || targetUserId === group.organizerId) {
        reportToTeam(group, user.id, targetUserId, body.reason, comment ? 'comment' : 'checkin', { checkinId: checkin.id, commentId });
        return json(res, 200, { ok: true, destination: 'team' });
      }
      const list = checkin.reports ?? [];
      if (!list.some(report => report.userId === user.id && report.commentId === commentId)) {
        reserveEntry(group, checkin, 'reports');
        const report = { id: token(), userId: user.id, reason: body.reason, reportedAt: now(), ...(commentId ? { commentId } : {}) };
        store.save(withCheckin(group, { ...checkin, reports: [...list, report] }));
      }
      return json(res, 200, { ok: true, destination: 'organizer' });
    }, jsonBody),
    'GET /api/challenges/reports': guard('read', ({ user, res, query }) => {
      const group = groupOf(query.get('id'), user.id);
      requireOrganizer(group, user.id);
      const viewer = viewerOf(group, user.id);
      const reports = reportedItems(group).sort((a, b) => b.report.reportedAt - a.report.reportedAt);
      const { items, nextOffset } = page(reports, pageOffset(query));
      return json(res, 200, { reports: items.map(({ checkin, report, comment }) => {
        const authorId = comment?.userId ?? checkin.userId;
        // Reports remain actionable across a block, without turning the queue into an
        // alternate reader for the post, its comment, or the identity of the reporter.
        const canRead = comment ? !!visibleComment(checkin, viewer, comment.id) : visibleThread(checkin, viewer);
        return { id: report.id, checkinId: checkin.id, reason: report.reason, reportedAt: report.reportedAt,
          author: canRead ? person(authorId) : { id: '', name: 'Participante' },
          ...(canRead ? { day: checkin.day } : { restricted: true }),
          ...(comment ? { commentId: comment.id, ...(canRead ? { comment: commentView(comment) } : {}) } : {}),
        };
      }), nextOffset });
    }),
    'POST /api/challenges/moderate': guard('write', ({ user, res, body }) => {
      const group = groupOf(body?.id, user.id);
      requireOrganizer(group, user.id);
      if (!['hide', 'dismiss'].includes(body.action)) throw invalid('challenge-moderation', 'Escolha ocultar o conteúdo ou arquivar a denúncia.');
      const item = reportedItems(group, true).find(({ report }) => report.id === body.reportId);
      if (!item) throw notFound();
      const { checkin, comment, report } = item;
      if (body.action === 'dismiss') {
        if (!report.dismissed) {
          const reports = checkin.reports.map(row => row === report ? { ...row, dismissed: true } : row);
          store.save(trimDismissedReports(withCheckin(group, { ...checkin, reports })));
        }
      } else {
        const next = comment ? deleteComment(checkin, comment) : dropInteractions({ ...checkin, shareWithGroup: false, audienceLocked: true });
        store.save(withCheckin(group, next));
      }
      return json(res, 200, { ok: true });
    }, jsonBody),
  };
}
