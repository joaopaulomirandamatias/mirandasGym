import { createHash } from 'node:crypto';
import { ChallengeError, LIMITS } from './limits.js';

const capacity = Object.freeze({
  comments: { group: 1100, thread: 60 },
  reactions: { group: 1500, thread: LIMITS.maxMembers },
  reports: { group: 400, thread: LIMITS.maxMembers },
});
const dismissedReportLimit = 300;
export const reactions = Object.freeze(['like', 'cheer', 'together']);
export const reportReasons = Object.freeze(['abuse', 'spam', 'privacy', 'other']);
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
export function validSocialData(group) {
  const validRelation = row => typeof row?.from === 'string' && typeof row.to === 'string' && row.from !== row.to;
  return optionalList(group.follows, validRelation) && optionalList(group.blocks, validRelation) && group.checkins.every(checkin =>
    optionalList(checkin.comments, row => userIdOf(row) && itemId(row.id) && typeof row.text === 'string' && row.text.length <= LIMITS.maxCommentLength && Number.isFinite(row.createdAt)) &&
    optionalList(checkin.reactions, row => userIdOf(row) && reactions.includes(row.reaction)) &&
    optionalList(checkin.reports, row => userIdOf(row) && itemId(row.id) && (row.commentId === undefined || itemId(row.commentId)) &&
      reportReasons.includes(row.reason) && Number.isFinite(row.reportedAt)) &&
    optionalList(checkin.commentTombstones, row => userIdOf(row) && itemId(row.id)));
}

// Blocking is bilateral for access. Only the current member's own relationship choices
// are in the response. In particular, there is no reverse lookup of who blocked whom.
export function memberView(group, userId, eligible) {
  const members = new Set(group.members.map(member => member.userId));
  const follows = new Set((group.follows ?? []).filter(row => row.from === userId).map(row => row.to));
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
    relationships: () => ({ following: [...follows].filter(canSeeMember), blocked: [...blocks].filter(id => members.has(id)) })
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
  return { ...group, blocks: [...blocks, { from, to }], follows: follows.filter(entry => !pair(entry, from, to)) };
}

export function visibleThread(checkin, viewer) {
  return published(checkin) && viewer.canSeeMember(checkin.userId);
}

export function visibleComments(checkin, viewer) {
  return (checkin.comments ?? []).filter(comment => viewer.canSeeMember(comment.userId));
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
  if (!checkin.comments && !checkin.reactions && !checkin.reports) return checkin;
  const { comments, reactions, reports, ...entry } = checkin;
  return { ...entry, commentTombstones: tombstones(checkin, comments ?? []) };
}

export function deleteComment(checkin, comment) {
  return { ...checkin,
    comments: checkin.comments.filter(item => item !== comment),
    reports: (checkin.reports ?? []).filter(report => report.commentId !== comment.id),
    commentTombstones: tombstones(checkin, [comment]) };
}

function withoutInteractionsBy(checkin, userId) {
  const { comments, reactions, reports, commentTombstones } = checkin;
  if (!comments && !reactions && !reports && !commentTombstones) return checkin;
  const removed = new Set((comments ?? []).filter(comment => comment.userId === userId).map(comment => comment.id));
  return { ...checkin,
    ...(comments ? { comments: comments.filter(comment => !removed.has(comment.id)) } : {}),
    ...(reactions ? { reactions: reactions.filter(reaction => reaction.userId !== userId) } : {}),
    ...(reports ? { reports: reports.filter(report => report.userId !== userId && !removed.has(report.commentId)) } : {}),
    ...(commentTombstones ? { commentTombstones: commentTombstones.filter(row => row.userId !== userId) } : {}) };
}

export function withoutMemberSocial(group, userId) {
  return { ...group,
    ...(group.follows ? { follows: group.follows.filter(entry => !touches(entry, userId)) } : {}),
    ...(group.blocks ? { blocks: group.blocks.filter(entry => !touches(entry, userId)) } : {}),
    checkins: group.checkins.filter(checkin => checkin.userId !== userId).map(checkin => withoutInteractionsBy(checkin, userId)) };
}
