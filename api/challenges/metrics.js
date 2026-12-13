import { published, visibleThread } from './social.js';

const MIN_PEOPLE = 3;

export function approvedDays(group) {
  const days = new Map();
  for (const checkin of group.checkins) {
    if (checkin.status !== 'approved') continue;
    if (!days.has(checkin.userId)) days.set(checkin.userId, new Map());
    const own = days.get(checkin.userId);
    if (!own.has(checkin.day)) own.set(checkin.day, checkin);
  }
  return days;
}

export function groupStatsFor(members, days) {
  const activeDays = new Set();
  let approvedCheckins = 0;
  let activeMembers = 0;
  for (const { userId } of members) {
    const approved = days.get(userId);
    if (!approved?.size) continue;
    approvedCheckins += approved.size;
    activeMembers++;
    for (const day of approved.keys()) activeDays.add(day);
  }
  return { approvedCheckins, activeDays: activeDays.size, activeMembers };
}

function activeViewers(group, members, viewerOf) {
  const viewers = new Map();
  return userId => {
    if (!members.has(userId)) return null;
    if (!viewers.has(userId)) {
      const viewer = viewerOf(group, userId);
      viewers.set(userId, viewer.canSeeMember(userId) ? viewer : null);
    }
    return viewers.get(userId);
  };
}

const counter = () => ({ count: 0, authors: new Set() });
function increment(metric, userId) {
  metric.count++;
  metric.authors.add(userId);
}

function socialActivity(checkin, viewerFor, replies, encouragements) {
  if (!published(checkin)) return;
  for (const { userId } of checkin.reactions ?? []) {
    const viewer = viewerFor(userId);
    if (viewer && visibleThread(checkin, viewer)) increment(encouragements, userId);
  }
  const comments = checkin.comments ?? [];
  const roots = new Map(comments.filter(comment => comment.parentId === undefined).map(comment => [comment.id, comment.userId]));
  for (const { parentId, userId } of comments) {
    if (parentId === undefined) continue;
    const parentAuthor = roots.get(parentId);
    const viewer = viewerFor(userId);
    const parentViewer = viewerFor(parentAuthor);
    if (viewer && parentViewer && visibleThread(checkin, viewer) && viewer.canSeeMember(parentAuthor) &&
        visibleThread(checkin, parentViewer)) increment(replies, userId);
  }
}

function visibleCount(universe, count, authors) {
  return universe >= MIN_PEOPLE && (count === 0 || authors >= MIN_PEOPLE) ? count : null;
}

export function summarizeChallengeMetrics(groups, { generatedAt, alive, viewerOf, isEnded, newsMutes }) {
  const participants = new Set();
  const completionMembers = new Set();
  const viewersByGroup = new Map();
  const participation = { memberships: 0, joinedByInvite: 0, withApprovedCheckin: 0 };
  const completion = { eligible: 0, reached: 0 };
  const rejectedPhotos = counter(), replies = counter(), encouragements = counter();

  for (const group of groups) {
    if (!alive(group.organizerId)) continue;
    const ids = new Set(group.members.map(({ userId }) => userId).filter(alive));
    const members = [...ids].map(userId => ({ userId }));
    const viewerFor = activeViewers(group, ids, viewerOf);
    viewersByGroup.set(group.id, viewerFor);
    const stats = groupStatsFor(members, approvedDays(group));
    for (const userId of ids) participants.add(userId);
    participation.memberships += ids.size;
    participation.joinedByInvite += ids.size - Number(ids.has(group.organizerId));
    participation.withApprovedCheckin += stats.activeMembers;
    if (group.collectiveGoalDays !== undefined && isEnded(group, generatedAt)) {
      completion.eligible++;
      if (stats.approvedCheckins >= group.collectiveGoalDays) completion.reached++;
      for (const userId of ids) completionMembers.add(userId);
    }

    for (const checkin of group.checkins) {
      if (!ids.has(checkin.userId)) continue;
      if (checkin.status === 'rejected') increment(rejectedPhotos, checkin.userId);
      socialActivity(checkin, viewerFor, replies, encouragements);
    }
  }

  const peopleWithMutes = new Set();
  for (const { challengeId, userId, mutedUserId } of newsMutes) {
    const viewerFor = viewersByGroup.get(challengeId);
    if (userId !== mutedUserId && !peopleWithMutes.has(userId) && viewerFor?.(userId)?.canSeeMember(mutedUserId)) {
      peopleWithMutes.add(userId);
    }
  }

  const people = participants.size;
  return {
    generatedAt,
    participation: people >= MIN_PEOPLE ? participation : null,
    completion: completion.eligible >= MIN_PEOPLE && completionMembers.size >= MIN_PEOPLE ? completion : null,
    rejectedPhotos: visibleCount(people, rejectedPhotos.count, rejectedPhotos.authors.size),
    engagement: {
      replies: visibleCount(people, replies.count, replies.authors.size),
      encouragements: visibleCount(people, encouragements.count, encouragements.authors.size),
      peopleWithMutes: visibleCount(people, peopleWithMutes.size, peopleWithMutes.size),
    },
  };
}
