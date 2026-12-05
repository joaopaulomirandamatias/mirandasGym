import { ChallengeError } from './limits.js';
import { memberView, published, reportReasons, visibleComment, visibleThread } from './social.js';

const ITEM_ID = /^[A-Za-z0-9_-]{22}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,80}$/;
const REPORT_KINDS = ['checkin', 'comment', 'member'];
const SCREEN_REASONS = ['abuse', 'explicit', 'privacy', 'spam'];
const RESOLUTIONS = ['approve', 'hide', 'dismiss', 'expired'];
const MAX_SCREENED = 30;
const MAX_REPORTS = 100;
const MAX_HISTORY = 80;

const itemId = value => typeof value === 'string' && ITEM_ID.test(value);
const userId = value => typeof value === 'string' && USER_ID.test(value);
const pending = entry => entry.resolution === undefined;

export function validModeration(group) {
  const cases = group.moderationCases;
  if (cases === undefined) return true;
  if (!Array.isArray(cases) || cases.length > MAX_SCREENED + MAX_REPORTS + MAX_HISTORY) return false;
  const ids = new Set();
  return cases.every(row => {
    if (!row || !itemId(row.id) || ids.has(row.id) || !userId(row.targetUserId) || !Number.isSafeInteger(row.createdAt) ||
        row.createdAt < 0 || (!pending(row) && !RESOLUTIONS.includes(row.resolution))) return false;
    ids.add(row.id);
    if (row.kind === 'screened-comment') {
      return itemId(row.checkinId) && SCREEN_REASONS.includes(row.reason) && row.reporterId === undefined &&
        (row.parentId === undefined || itemId(row.parentId)) && (row.requested === undefined || row.requested === true) &&
        (pending(row) ? typeof row.text === 'string' && row.text.length > 0 && row.text.length <= 280 : row.text === undefined);
    }
    return REPORT_KINDS.includes(row.kind) && reportReasons.includes(row.reason) && userId(row.reporterId) &&
      row.reporterId !== row.targetUserId && row.text === undefined &&
      (row.kind === 'member' ? row.checkinId === undefined : itemId(row.checkinId)) &&
      (row.kind === 'comment' ? itemId(row.commentId) : row.commentId === undefined);
  });
}

export function moderationTarget(group, entry, viewerOf, checkins) {
  const viewer = viewerOf(group, entry.targetUserId);
  if (!viewer.canSeeMember(entry.targetUserId)) return null;
  if (entry.kind === 'member') return {};
  const checkin = checkins.get(entry.checkinId);
  if (!published(checkin) || !viewerOf(group, checkin.userId).canSeeMember(checkin.userId)) return null;
  if (entry.kind === 'checkin') return entry.targetUserId === checkin.userId ? { checkin } : null;
  if (entry.kind === 'screened-comment') {
    if (!visibleThread(checkin, viewer)) return null;
    const parent = entry.parentId && visibleComment(checkin, viewer, entry.parentId);
    if (entry.parentId && (!parent || parent.parentId !== undefined)) return null;
    return { checkin, parent };
  }
  const comment = checkin.comments?.find(row => row.id === entry.commentId);
  if (comment?.userId !== entry.targetUserId) return null;
  if (comment.parentId && !checkin.comments.some(row => row.id === comment.parentId && viewerOf(group, row.userId).canSeeMember(row.userId))) return null;
  return { checkin, comment };
}

export function trimModeration(group) {
  if (!group.moderationCases?.length) return group;
  const ids = new Set(group.members.map(member => member.userId));
  const viewerOf = (entry, id) => memberView(entry, id, () => true);
  let changed = false;
  const retained = [];
  const checkins = new Map(group.checkins.map(pic => [pic.id, pic]));
  const tombstones = new Map();
  for (const entry of group.moderationCases) {
    if (!ids.has(entry.targetUserId) || (entry.reporterId && !ids.has(entry.reporterId)) ||
        (entry.checkinId && !checkins.has(entry.checkinId))) { changed = true; continue; }
    if (pending(entry) && !moderationTarget(group, entry, viewerOf, checkins)) {
      changed = true;
      if (entry.kind === 'screened-comment') {
        if (entry.requested) {
          let markers = tombstones.get(entry.checkinId);
          if (!markers) tombstones.set(entry.checkinId, markers = []);
          markers.push({ id: entry.id, userId: entry.targetUserId });
        }
        retained.push(resolvedEntry(entry, 'expired'));
      }
      continue;
    }
    retained.push(entry);
  }
  const archived = retained.filter(entry => !pending(entry));
  const excess = new Set(archived.slice(0, Math.max(0, archived.length - MAX_HISTORY)));
  if (!changed && !excess.size) return group;
  return { ...group, moderationCases: retained.filter(entry => !excess.has(entry)),
    ...(tombstones.size ? { checkins: group.checkins.map(checkin => tombstones.has(checkin.id)
      ? { ...checkin, commentTombstones: [...(checkin.commentTombstones ?? []), ...tombstones.get(checkin.id)] } : checkin) } : {}) };
}

function resolvedEntry(entry, resolution) {
  const { text, ...reference } = entry;
  return { ...reference, resolution };
}

export function recordModeration(group, entry) {
  const cases = group.moderationCases ?? [];
  const screened = entry.kind === 'screened-comment';
  const active = cases.filter(row => pending(row) && (row.kind === 'screened-comment') === screened).length;
  if (active >= (screened ? MAX_SCREENED : MAX_REPORTS)) {
    throw new ChallengeError(429, 'challenge-moderation-limit', 'A fila de moderação está cheia. Tente novamente mais tarde.');
  }
  return { ...group, moderationCases: [...cases, entry] };
}

export function resolveModeration(group, entry, action) {
  return { ...group, moderationCases: group.moderationCases.map(row => row === entry ? resolvedEntry(row, action) : row) };
}

export function migrateOrganizerReports(group) {
  const existing = group.moderationCases ?? [];
  let remaining = MAX_REPORTS - existing.filter(row => pending(row) && row.kind !== 'screened-comment').length;
  if (remaining <= 0) return group;
  const members = new Set(group.members.map(row => row.userId));
  const known = new Set(existing.map(row => row.id));
  const migrated = [];
  const checkins = group.checkins.map(checkin => {
    if (remaining <= 0 || !published(checkin) || !checkin.reports?.length) return checkin;
    const kept = checkin.reports.filter(report => {
      if (remaining <= 0 || report.dismissed || report.userId === group.organizerId || !members.has(report.userId)) return true;
      const targetUserId = report.commentId ? checkin.comments?.find(comment => comment.id === report.commentId)?.userId : checkin.userId;
      if (targetUserId !== group.organizerId) return true;
      if (!known.has(report.id)) {
        migrated.push({ id: report.id, kind: report.commentId ? 'comment' : 'checkin', reason: report.reason, reporterId: report.userId,
          targetUserId, createdAt: Math.trunc(report.reportedAt), checkinId: checkin.id, ...(report.commentId ? { commentId: report.commentId } : {}) });
        known.add(report.id);
        remaining--;
      }
      return false;
    });
    return kept.length === checkin.reports.length ? checkin : { ...checkin, reports: kept };
  });
  if (checkins.every((row, i) => row === group.checkins[i])) return group;
  return { ...group, checkins, moderationCases: [...existing, ...migrated] };
}
