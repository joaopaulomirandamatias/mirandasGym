import { createHash } from 'node:crypto';
import { ChallengeError, LIMITS } from './limits.js';

const capacity = Object.freeze({
  comments: { group: 1100, thread: 60 },
  reactions: { group: 1500, thread: LIMITS.maxMembers },
  reports: { group: 400, thread: LIMITS.maxMembers },
  conversations: { group: 1200, thread: LIMITS.maxMembers },
});
const dismissedReportLimit = 300;
export const reactions = Object.freeze(['like', 'cheer', 'together']);
export const reportReasons = Object.freeze(['abuse', 'spam', 'privacy', 'explicit', 'other']);
export const relationshipOperations = Object.freeze(['follow', 'unfollow', 'block', 'unblock']);

const allows = (entry, from, to) => entry.from === from && entry.to === to;
const touches = (entry, id) => entry.from === id || entry.to === id;
const pair = (entry, a, b) => allows(entry, a, b) || allows(entry, b, a);
export const published = checkin => checkin?.status === 'approved' && checkin.shareWithGroup === true && checkin.audienceLocked !== true;

function optionalList(value, valid) {
  return value === undefined || (Array.isArray(value) && value.every(valid));
}

const itemId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);
const userIdOf = entry => typeof entry?.userId === 'string' && !!entry.userId;
function validComments(rows) {
  if (!optionalList(rows, row => userIdOf(row) && itemId(row.id) && typeof row.text === 'string' &&
      row.text.length <= LIMITS.maxCommentLength && Number.isFinite(row.createdAt) &&
      (row.parentId === undefined || itemId(row.parentId)))) return false;
  if (!rows) return true;
  const roots = new Set(rows.filter(row => row.parentId === undefined).map(row => row.id));
  return new Set(rows.map(row => row.id)).size === rows.length &&
    rows.every(row => row.parentId === undefined || roots.has(row.parentId));
}

export function validSocialData(group) {
  const validRelation = row => typeof row?.from === 'string' && typeof row.to === 'string' && row.from !== row.to;
  const members = new Set(group.members.map(member => member?.userId));
  return optionalList(group.follows, validRelation) && optionalList(group.blocks, validRelation) && group.checkins.every(checkin =>
    validComments(checkin.comments) &&
    optionalList(checkin.conversationFollowers, row => userIdOf(row) && members.has(row.userId) && itemId(row.subscriptionId)) &&
    new Set((checkin.conversationFollowers ?? []).map(row => row.userId)).size === (checkin.conversationFollowers?.length ?? 0) &&
    optionalList(checkin.reactions, row => userIdOf(row) && reactions.includes(row.reaction)) &&
    optionalList(checkin.reports, row => userIdOf(row) && itemId(row.id) && (row.commentId === undefined || itemId(row.commentId)) &&
      reportReasons.includes(row.reason) && Number.isFinite(row.reportedAt)) &&
    optionalList(checkin.commentTombstones, row => userIdOf(row) && itemId(row.id)));
}

// Blocking is bilateral for access. Only the current member's own relationship choices
// are in the response. In particular, there is no reverse lookup of who blocked whom.
export function memberView(group, userId, eligible) {
  const members = new Set(group.members.map(member => member.userId));
  const follows = new Map((group.follows ?? []).filter(row => row.from === userId).map(row => [row.to, row.newsFollowedEpoch ?? 0]));
  const blocks = new Set((group.blocks ?? []).filter(row => row.from === userId).map(row => row.to));
  const blockedBy = new Set((group.blocks ?? []).filter(row => row.to === userId).map(row => row.from));
  const statuses = new Map();
  const active = id => {
    if (!members.has(id)) return false;
    if (!statuses.has(id)) statuses.set(id, eligible(id));
    return statuses.get(id);
  };
  const canSeeMember = id => active(id) && !blocks.has(id) && !blockedBy.has(id);
  return {
    userId, canSeeMember,
    follows: id => follows.has(id) && canSeeMember(id),
    followedAtEpoch: (id, epoch) => follows.has(id) && follows.get(id) <= epoch && canSeeMember(id),
    relationships: () => ({ following: [...follows.keys()].filter(canSeeMember), blocked: [...blocks].filter(id => members.has(id)) })
  };
}

export function changeRelationship(group, from, to, operation) {
  const follows = group.follows ?? [];
  const blocks = group.blocks ?? [];
  if (operation === 'follow') {
    return follows.some(entry => allows(entry, from, to)) ? group : { ...group, follows: [...follows, { from, to }] };
  }
  if (operation === 'unfollow') {
    const next = follows.filter(entry => !allows(entry, from, to));
    return next.length === follows.length ? group : { ...group, follows: next };
  }
  if (operation === 'unblock') {
    const next = blocks.filter(entry => !allows(entry, from, to));
    return next.length === blocks.length ? group : { ...group, blocks: next };
  }
  if (blocks.some(entry => allows(entry, from, to))) return group;
  return { ...group, blocks: [...blocks, { from, to }], follows: follows.filter(entry => !pair(entry, from, to)),
    checkins: group.checkins.map(checkin => checkin.userId === from ? unsubscribe(checkin, to)
      : checkin.userId === to ? unsubscribe(checkin, from) : checkin) };
}

export function visibleThread(checkin, viewer) {
  return published(checkin) && viewer.canSeeMember(checkin.userId);
}

export function quickReactionFor(checkin, viewer) {
  if (!visibleThread(checkin, viewer) || checkin.userId === viewer.userId) return undefined;
  return checkin.reactions?.find(row => row.userId === viewer.userId)?.reaction ?? null;
}

export function visibleComments(checkin, viewer) {
  if (!visibleThread(checkin, viewer)) return [];
  const readable = (checkin.comments ?? []).filter(comment => viewer.canSeeMember(comment.userId));
  const roots = new Set(readable.filter(comment => comment.parentId === undefined).map(comment => comment.id));
  return readable.filter(comment => comment.parentId === undefined || roots.has(comment.parentId));
}

export function visibleComment(checkin, viewer, id) {
  return visibleComments(checkin, viewer).find(comment => comment.id === id) ?? null;
}

export function conversationSubscription(checkin, userId) {
  return checkin.conversationFollowers?.find(row => row.userId === userId);
}

function unsubscribe(checkin, userId) {
  if (!conversationSubscription(checkin, userId)) return checkin;
  return { ...checkin, conversationFollowers: checkin.conversationFollowers.filter(entry => entry.userId !== userId) };
}

export function setConversationFollowing(group, checkin, userId, following, token) {
  if (!following) return unsubscribe(checkin, userId);
  if (conversationSubscription(checkin, userId)) return checkin;
  reserveEntry(group, checkin, 'conversations');
  return { ...checkin, conversationFollowers: [...(checkin.conversationFollowers ?? []), { userId, subscriptionId: token() }] };
}

function discussionMessage(group, { checkinId, commentId, parentId, authorId }) {
  const checkin = group?.checkins.find(row => row.id === checkinId);
  if (!published(checkin)) return null;
  const comment = checkin.comments?.find(row => row.id === commentId && row.parentId === parentId && row.userId === authorId);
  if (!comment) return null;
  const parent = parentId && checkin.comments.find(row => row.id === parentId && row.parentId === undefined);
  return parentId && !parent ? null : { checkin, authorId, parent };
}

function discussionVisible(group, { checkin, authorId, parent }, viewerId, epoch, viewerOf) {
  if (viewerId === authorId) return false;
  const viewer = viewerOf(group, viewerId);
  const authors = [checkin.userId, authorId, ...(parent ? [parent.userId] : [])];
  return viewer.canSeeMember(viewerId) && authors.every(id => viewer.canSeeMember(id)) && !(group.newsBlocks ?? []).some(row =>
    row.epoch > epoch && authors.some(id => pair(row, viewerId, id)));
}

export function conversationAudience(group, event, viewerOf) {
  const message = discussionMessage(group, event);
  if (!message) return null;
  const epoch = group.newsEpoch ?? 0;
  return { epoch, followers: (message.checkin.conversationFollowers ?? []).filter(({ userId }) =>
    discussionVisible(group, message, userId, epoch, viewerOf)) };
}

export function canSeeConversation(group, event, viewerOf) {
  const { viewerId, subscriptionId, epoch } = event;
  const message = discussionMessage(group, event);
  return !!message && itemId(subscriptionId) && Number.isSafeInteger(epoch) && epoch >= 0 &&
    conversationSubscription(message.checkin, viewerId)?.subscriptionId === subscriptionId &&
    discussionVisible(group, message, viewerId, epoch, viewerOf);
}

export function socialView(checkin, viewer) {
  const reactionCounts = { like: 0, cheer: 0, together: 0 };
  let myReaction = null;
  for (const { userId, reaction } of checkin.reactions ?? []) {
    if (!viewer.canSeeMember(userId)) continue;
    reactionCounts[reaction]++;
    if (userId === viewer.userId) myReaction = reaction;
  }
  return { reactionCounts, myReaction, commentCount: visibleComments(checkin, viewer).length };
}

function entries(checkin, kind) {
  if (kind === 'comments') return (checkin.comments?.length ?? 0) + (checkin.commentTombstones?.length ?? 0);
  if (kind === 'reports') return (checkin.reports ?? []).filter(report => !report.dismissed).length;
  if (kind === 'conversations') return checkin.conversationFollowers?.length ?? 0;
  return checkin.reactions?.length ?? 0;
}

export function reserveEntry(group, checkin, kind) {
  const max = capacity[kind];
  if (entries(checkin, kind) >= max.thread || group.checkins.reduce((total, pic) => total + entries(pic, kind), 0) >= max.group) {
    throw new ChallengeError(409, 'challenge-social-limit', 'O desafio atingiu o limite de interações armazenadas.');
  }
}

// Dismissals release capacity for reports. Keep recent acknowledgements for retries
// while bounding the amount of diagnostic history stored with the challenge.
export function trimDismissedReports(group) {
  const dismissed = group.checkins.flatMap(checkin => (checkin.reports ?? []).filter(report => report.dismissed));
  if (dismissed.length <= dismissedReportLimit) return group;
  dismissed.sort((a, b) => a.reportedAt - b.reportedAt);
  const excess = new Set(dismissed.slice(0, dismissed.length - dismissedReportLimit));
  return { ...group, checkins: group.checkins.map(checkin => checkin.reports?.some(report => excess.has(report))
    ? { ...checkin, reports: checkin.reports.filter(report => !excess.has(report)) } : checkin) };
}

export function commentKey(checkinId, userId, requestId) {
  return createHash('sha256').update(JSON.stringify([checkinId, userId, requestId])).digest().subarray(0, 16).toString('base64url');
}

export function tombstones(checkin, comments) {
  return [...(checkin.commentTombstones ?? []), ...comments.filter(comment => comment.requested)
    .map(({ id, userId }) => ({ id, userId }))];
}

export function dropInteractions(checkin) {
  if (!checkin.comments && !checkin.reactions && !checkin.reports && !checkin.conversationFollowers) return checkin;
  const { comments, reactions, reports, conversationFollowers, ...entry } = checkin;
  return { ...entry, commentTombstones: tombstones(checkin, comments ?? []) };
}

export function deleteComment(checkin, comment) {
  const branch = checkin.comments.filter(item => item.id === comment.id || item.parentId === comment.id);
  const removed = new Set(branch.map(item => item.id));
  return { ...checkin,
    comments: checkin.comments.filter(item => !removed.has(item.id)),
    reports: (checkin.reports ?? []).filter(report => !removed.has(report.commentId)),
    commentTombstones: tombstones(checkin, branch) };
}

function withoutInteractionsBy(checkin, userId) {
  const { comments, reactions, reports, commentTombstones } = checkin;
  if (!comments && !reactions && !reports && !commentTombstones) return checkin;
  const authored = new Set((comments ?? []).filter(comment => comment.userId === userId).map(comment => comment.id));
  const removedComments = (comments ?? []).filter(comment => authored.has(comment.id) || authored.has(comment.parentId));
  const removed = new Set(removedComments.map(comment => comment.id));
  return { ...checkin,
    ...(comments ? { comments: comments.filter(comment => !removed.has(comment.id)) } : {}),
    ...(reactions ? { reactions: reactions.filter(reaction => reaction.userId !== userId) } : {}),
    ...(reports ? { reports: reports.filter(report => report.userId !== userId && !removed.has(report.commentId)) } : {}),
    ...(commentTombstones || removed.size ? { commentTombstones: tombstones(checkin, removedComments).filter(row => row.userId !== userId) } : {}) };
}

export function withoutMemberSocial(group, userId) {
  return { ...group,
    ...(group.follows ? { follows: group.follows.filter(entry => !touches(entry, userId)) } : {}),
    ...(group.blocks ? { blocks: group.blocks.filter(entry => !touches(entry, userId)) } : {}),
    checkins: group.checkins.filter(checkin => checkin.userId !== userId)
      .map(checkin => withoutInteractionsBy(unsubscribe(checkin, userId), userId)) };
}
