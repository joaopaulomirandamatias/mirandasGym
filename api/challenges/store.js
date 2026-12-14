import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';
import { ChallengeError, LIMITS } from './limits.js';
import { migrateOrganizerReports, trimModeration, validModeration } from './moderation-state.js';
import { validPairData, withoutMemberPairs } from './pair-routes.js';
import { published, validSocialData, withoutMemberSocial } from './social.js';

const MIB = 1024 * 1024;
const PHOTO_NAME = /^([A-Za-z0-9_-]{22})\.png(?:\.tmp)?$/;
const PHOTO_ID = /^[A-Za-z0-9_-]{22}$/;
const unavailable = () => new ChallengeError(503, 'challenge-storage', 'O armazenamento dos desafios está indisponível.');
const retainedIds = groups => new Set(groups.flatMap(group => group.checkins.map(checkin => checkin.id)));
const publicationStates = new Set(['unseen', 'published', 'withdrawn']);
const pairKey = ({ from, to }) => JSON.stringify(from < to ? [from, to] : [to, from]);
const followKey = ({ from, to }) => JSON.stringify([from, to]);

export function isDebutCheckin(group, checkin) {
  return group.firstSharedBy?.some(({ userId, checkinId }) => userId === checkin.userId && checkinId === checkin.id) === true;
}

function seedDebuts(group) {
  if (group.firstSharedBy !== undefined) return group;
  const first = new Map();
  // An ambiguous legacy withdrawal may be an earlier publication. Preserve that reference
  // so a subsequent check-in cannot replace it. Only a visible thread can display a debut.
  const recorded = group.checkins.filter(checkin => checkin.newsPublishedEpoch !== undefined ||
    checkin.newsPublication === 'published' || checkin.newsPublication === 'withdrawn' || published(checkin));
  recorded.sort((a, b) => (a.newsPublishedEpoch ?? 0) - (b.newsPublishedEpoch ?? 0) ||
    (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
  for (const { userId, id } of recorded) {
    if (typeof userId === 'string' && userId && !first.has(userId)) first.set(userId, { userId, checkinId: id });
  }
  return { ...group, firstSharedBy: [...first.values()] };
}

export function firstNewsPublication(previous, next) {
  return published(next) && !published(previous) && (!previous || previous.newsPublication === 'unseen' ||
    (previous.newsPublication === undefined && previous.status === 'pending'));
}

function withNewsPublication(previous, checkin, epoch, publishedAt) {
  if (previous === checkin || previous?.newsPublication === 'withdrawn') return checkin;
  if (firstNewsPublication(previous, checkin)) {
    return { ...checkin, newsPublication: 'published', newsPublishedAt: publishedAt, newsPublishedEpoch: epoch };
  }
  if (!previous) return { ...checkin, newsPublication: 'unseen' };
  if (published(previous) && !published(checkin)) return { ...checkin, newsPublication: 'withdrawn' };
  // A legacy check-in that was already reviewed in private may have been shared and then hidden
  // before the journal recorded publication history. It can still be shared in the group's feed.
  if (!published(previous) && published(checkin)) return { ...checkin, newsPublication: 'withdrawn' };
  return checkin;
}

function trackNewsChanges(previous, group, now) {
  let next = group;
  const newsEpoch = (previous.newsEpoch ?? 0) + 1;
  const newMilestone = previous.collectiveMilestone === undefined && group.collectiveMilestone;
  let publishedCheckin = false;
  if (previous.checkins !== group.checkins) {
    const publishedAt = newMilestone?.createdAt ?? now();
    const before = new Map(previous.checkins.map(checkin => [checkin.id, checkin]));
    const debuts = new Set(previous.firstSharedBy.map(row => row.userId));
    const firstShared = [];
    next = { ...next, checkins: group.checkins.map(checkin => {
      const prior = before.get(checkin.id);
      const revised = withNewsPublication(prior, checkin, newsEpoch, publishedAt);
      const newPublication = revised.newsPublishedEpoch === newsEpoch;
      const legacyShared = prior?.newsPublication === undefined && !published(prior) &&
        revised.newsPublication === 'withdrawn' && published(revised);
      publishedCheckin ||= newPublication;
      if ((newPublication || legacyShared) && !debuts.has(revised.userId)) {
        debuts.add(revised.userId);
        firstShared.push({ userId: revised.userId, checkinId: revised.id });
      }
      return revised;
    }) };
    if (firstShared.length) next.firstSharedBy = [...previous.firstSharedBy, ...firstShared];
  }
  const currentMembers = new Set(previous.members.map(member => member.userId));
  const joined = group.members.filter(member => !currentMembers.has(member.userId));
  const oldPairs = previous.blocks === group.blocks ? null : new Set((previous.blocks ?? []).map(pairKey));
  const blocked = oldPairs ? (group.blocks ?? []).filter(row => !oldPairs.has(pairKey(row))) : [];
  const follows = group.follows ?? [];
  const oldFollows = previous.follows === group.follows ? null : new Set((previous.follows ?? []).map(followKey));
  const newFollows = oldFollows && follows.some(row => !oldFollows.has(followKey(row)));
  if (!publishedCheckin && !newFollows && !newMilestone && !joined.length && !blocked.length) return next;

  next = { ...next, newsEpoch };
  if (newFollows) next.follows = follows.map(row => oldFollows.has(followKey(row)) ? row : { ...row, newsFollowedEpoch: newsEpoch });
  if (newMilestone) next.collectiveMilestone = { ...newMilestone, newsEpoch };
  if (joined.length) next.members = group.members.map(member => currentMembers.has(member.userId) ? member : { ...member, newsJoinedEpoch: newsEpoch });
  if (blocked.length) {
    const boundaries = new Map((group.newsBlocks ?? []).map(row => [pairKey(row), row]));
    for (const row of blocked) boundaries.set(pairKey(row), { ...row, epoch: newsEpoch });
    next.newsBlocks = [...boundaries.values()];
  }
  return next;
}

function validNewsHistory(group) {
  const epoch = group.newsEpoch ?? 0;
  const validEpoch = value => Number.isSafeInteger(value) && value >= 0 && value <= epoch;
  if (!validEpoch(epoch)) return false;
  const members = new Set(group.members.map(member => member?.userId));
  const { newsBlocks } = group;
  return group.members.every(member => member?.newsJoinedEpoch === undefined || validEpoch(member.newsJoinedEpoch)) &&
    (group.follows ?? []).every(row => row.newsFollowedEpoch === undefined || validEpoch(row.newsFollowedEpoch)) &&
    (group.collectiveMilestone?.newsEpoch === undefined || validEpoch(group.collectiveMilestone.newsEpoch)) &&
    group.checkins.every(({ newsPublication, newsPublishedAt, newsPublishedEpoch }) =>
      (newsPublication === undefined || publicationStates.has(newsPublication)) &&
      (newsPublishedAt === undefined && newsPublishedEpoch === undefined ||
        (newsPublication === 'published' || newsPublication === 'withdrawn') &&
          Number.isSafeInteger(newsPublishedAt) && newsPublishedAt >= 0 && newsPublishedAt < 8.64e15 && validEpoch(newsPublishedEpoch))) &&
    (newsBlocks === undefined || (Array.isArray(newsBlocks) && newsBlocks.length <= members.size * (members.size - 1) / 2 &&
      newsBlocks.every(row => row && row.from !== row.to && members.has(row.from) && members.has(row.to) && validEpoch(row.epoch))));
}

function validDebutHistory(group) {
  const { firstSharedBy } = group;
  if (firstSharedBy === undefined) return true;
  if (!Array.isArray(firstSharedBy)) return false;
  const users = new Set();
  const photos = new Set();
  const authors = new Map(group.checkins.map(checkin => [checkin.id, checkin.userId]));
  for (const row of firstSharedBy) {
    if (typeof row?.userId !== 'string' || !row.userId || typeof row.checkinId !== 'string' || !PHOTO_ID.test(row.checkinId) ||
        users.has(row.userId) || photos.has(row.checkinId) || (authors.has(row.checkinId) && authors.get(row.checkinId) !== row.userId)) return false;
    users.add(row.userId);
    photos.add(row.checkinId);
  }
  return true;
}

function validTeams(group) {
  const { teams, members, checkins } = group;
  if (teams === undefined) return true;
  if (!Array.isArray(teams) || teams.length < 2 || teams.length > LIMITS.maxTeams) return false;
  if (teams.some(team => typeof team?.id !== 'string' || !team.id || typeof team.name !== 'string' || !team.name)) return false;
  const ids = new Set(teams.map(team => team.id));
  if (ids.size !== teams.length) return false;
  const validAssignment = item => item && (item.teamId === undefined || ids.has(item.teamId));
  return members.every(validAssignment) && checkins.every(validAssignment);
}

function validCollectiveMilestone(group) {
  const milestone = group.collectiveMilestone;
  if (milestone == null) return true;
  const { createdAt, recipients } = milestone;
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt >= 8.64e15 || !Array.isArray(recipients)) return false;
  const members = new Set(group.members.map(member => member?.userId));
  return recipients.length <= members.size && new Set(recipients).size === recipients.length &&
    recipients.every(id => typeof id === 'string' && members.has(id));
}

export function createChallengeStore(dataDir, now = Date.now) {
  const directory = path.join(dataDir, 'challenges');
  const photos = path.join(directory, 'photos');
  const statePath = path.join(directory, 'state.json');
  function photoPath(id) {
    if (typeof id !== 'string' || !PHOTO_ID.test(id)) throw unavailable();
    return path.join(photos, `${id}.png`);
  }
  let groups;

  function removeFile(file, strict = false) {
    try { fs.unlinkSync(file); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      if (strict) throw error;
      console.error('challenge photo could not be removed:', error.code);
    }
  }

  function removeOrphanPhotos(used, strict = false) {
    let names;
    try { names = fs.readdirSync(photos); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names) {
      const match = PHOTO_NAME.exec(name);
      if (match && (name.endsWith('.tmp') || !used.has(match[1]))) removeFile(path.join(photos, name), strict);
    }
  }

  function read({ cleanPhotos = true } = {}) {
    if (groups) return groups;
    let state;
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw unavailable();
      // A fresh installation has no stored photos. Missing state with existing photos may be
      // a damaged volume or a partial restore. Preserve the files until the state is recovered.
      if (fs.existsSync(photos) && fs.readdirSync(photos).some(name => name.endsWith('.png') && PHOTO_NAME.test(name))) throw unavailable();
      state = { version: 1, groups: [] };
    }
    if (state?.version !== 1 || !Array.isArray(state.groups) || state.groups.some(group =>
      !Array.isArray(group?.members) || !Array.isArray(group?.checkins) ||
      group.checkins.some(checkin => typeof checkin?.id !== 'string' || !PHOTO_ID.test(checkin.id)) ||
      !validTeams(group) || !validSocialData(group) || !validPairData(group) || !validCollectiveMilestone(group) ||
      !validNewsHistory(group) || !validDebutHistory(group) || !validModeration(group))) {
      throw unavailable();
    }
    // A crash after moving an upload into place but before committing its reference leaves an
    // orphan. A crash after withdrawal can leave one too. A photo is never served without the ref.
    if (cleanPhotos) removeOrphanPhotos(retainedIds(state.groups));
    groups = state.groups.map(group => migrateOrganizerReports(trimModeration(seedDebuts(group))));
    return groups;
  }

  function commit(next, { cleanPhotos = true } = {}) {
    const previous = read();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(statePath, JSON.stringify({ version: 1, groups: next }), 0o600);
    groups = next;
    if (!cleanPhotos) return;
    const retained = retainedIds(next);
    for (const { checkins } of previous) {
      for (const old of checkins) if (!retained.has(old.id)) removeFile(photoPath(old.id));
    }
  }

  function save(group) {
    const all = read();
    const previous = all.find(entry => entry.id === group.id);
    const next = migrateOrganizerReports(trimModeration(previous ? trackNewsChanges(previous, group, now) : seedDebuts(group)));
    commit(previous ? all.map(entry => entry === previous ? next : entry) : [...all, next]);
    return next;
  }

  function savePhoto(group, checkin, data) {
    let mine = 0, total = 0;
    for (const current of read()) {
      for (const pic of current.checkins) {
        total += pic.bytes;
        if (pic.userId === checkin.userId) mine += pic.bytes;
      }
    }
    if (mine + data.length > 20 * MIB) throw new ChallengeError(413, 'photo-quota', 'Retira fotos antigas para liberar espaço.');
    fs.mkdirSync(photos, { recursive: true, mode: 0o700 });
    const { bavail, bsize } = fs.statfsSync(photos, { bigint: true });
    if (total + data.length > 256 * MIB || bavail * bsize < BigInt(128 * MIB + data.length)) {
      throw new ChallengeError(507, 'challenge-storage-full', 'O servidor está sem espaço para fotos dos desafios.');
    }
    const file = photoPath(checkin.id);
    try {
      atomicWrite(file, data, 0o600);
      save(group);
    } catch (error) {
      removeFile(file);
      removeFile(`${file}.tmp`);
      throw error;
    }
  }

  function removeUser(userId, { cleanPhotos = true } = {}) {
    const all = read({ cleanPhotos });
    const affected = new Set(all.filter(group => group.organizerId === userId || group.members.some(member => member.userId === userId) ||
      group.firstSharedBy.some(row => row.userId === userId)));
    if (!affected.size) return [];
    commit(all.filter(group => group.organizerId !== userId).map(group => affected.has(group)
      ? { ...withoutMember(group, userId), firstSharedBy: group.firstSharedBy.filter(row => row.userId !== userId) }
      : group), { cleanPhotos });
    return [...affected].map(({ id, organizerId }) => ({ id, challengeRemoved: organizerId === userId }));
  }

  return {
    read, save, savePhoto, removeUser,
    cleanRemovedPhotos: () => removeOrphanPhotos(retainedIds(read({ cleanPhotos: false })), true),
    remove: id => commit(read().filter(group => group.id !== id)),
    readPhoto: id => {
      try { return fs.readFileSync(photoPath(id)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
  };
}

export function withoutMember(group, userId) {
  return trimModeration({
    ...withoutMemberPairs(withoutMemberSocial(group, userId), userId),
    ...(group.newsBlocks ? { newsBlocks: group.newsBlocks.filter(row => row.from !== userId && row.to !== userId) } : {}),
    members: group.members.filter(member => member.userId !== userId),
  });
}
