import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';
import { ChallengeError, LIMITS } from './limits.js';
import { validPairData, withoutMemberPairs } from './pair-routes.js';
import { validSocialData, withoutMemberSocial } from './social.js';

const MIB = 1024 * 1024;
const PHOTO_NAME = /^([A-Za-z0-9_-]{22})\.png(?:\.tmp)?$/;
const PHOTO_ID = /^[A-Za-z0-9_-]{22}$/;
const unavailable = () => new ChallengeError(503, 'challenge-storage', 'O armazenamento dos desafios está indisponível.');
const retainedIds = groups => new Set(groups.flatMap(group => group.checkins.map(checkin => checkin.id)));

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
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !Array.isArray(recipients)) return false;
  const members = new Set(group.members.map(member => member?.userId));
  return recipients.length <= members.size && new Set(recipients).size === recipients.length &&
    recipients.every(id => typeof id === 'string' && members.has(id));
}

export function createChallengeStore(dataDir) {
  const directory = path.join(dataDir, 'challenges');
  const photos = path.join(directory, 'photos');
  const statePath = path.join(directory, 'state.json');
  function photoPath(id) {
    if (typeof id !== 'string' || !PHOTO_ID.test(id)) throw unavailable();
    return path.join(photos, `${id}.png`);
  }
  let groups;

  function removeFile(file) {
    try { fs.unlinkSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('challenge photo could not be removed:', error.code);
    }
  }

  function read() {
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
      !validTeams(group) || !validSocialData(group) || !validPairData(group) || !validCollectiveMilestone(group))) {
      throw unavailable();
    }
    // A crash after moving an upload into place but before committing its reference leaves an
    // orphan. A crash after withdrawal can leave one too. A photo is never served without the ref.
    const used = retainedIds(state.groups);
    if (fs.existsSync(photos)) {
      for (const name of fs.readdirSync(photos)) {
        const match = PHOTO_NAME.exec(name);
        if (match && (name.endsWith('.tmp') || !used.has(match[1]))) removeFile(path.join(photos, name));
      }
    }
    groups = state.groups;
    return groups;
  }

  function commit(next) {
    const previous = read();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(statePath, JSON.stringify({ version: 1, groups: next }), 0o600);
    groups = next;
    const retained = retainedIds(next);
    for (const { checkins } of previous) {
      for (const old of checkins) if (!retained.has(old.id)) removeFile(photoPath(old.id));
    }
  }

  function save(group) {
    const all = read();
    commit(all.some(g => g.id === group.id) ? all.map(g => g.id === group.id ? group : g) : [...all, group]);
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

  function removeUser(userId) {
    const all = read();
    const affected = new Set(all.filter(group => group.organizerId === userId || group.members.some(member => member.userId === userId)));
    if (!affected.size) return [];
    commit(all.filter(group => group.organizerId !== userId).map(group => affected.has(group) ? withoutMember(group, userId) : group));
    return [...affected].map(({ id, organizerId }) => ({ id, challengeRemoved: organizerId === userId }));
  }

  return {
    read, save, savePhoto, removeUser,
    remove: id => commit(read().filter(group => group.id !== id)),
    readPhoto: id => {
      try { return fs.readFileSync(photoPath(id)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
  };
}

export function withoutMember(group, userId) {
  return {
    ...withoutMemberPairs(withoutMemberSocial(group, userId), userId),
    members: group.members.filter(member => member.userId !== userId),
  };
}
