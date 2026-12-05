import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { BuddyStorageError } from './store.js';

const AAD = 'buddy-friends:v1';
const membershipOf = (group, uid) => group.members.find(member => member.uid === uid);
export const groupCycle = group => ({ kind: 'group', ownerId: group.id, startsAt: group.startsAt,
  expiresAt: group.expiresAt, buddyCredits: group.limit });

export function createBuddyFriends({ dir, secret, now, ownerExists }) {
  const key = deriveKey('budboost-buddy-friends:' + secret);
  const file = path.join(dir, 'friends.enc');

  function read() {
    try {
      const state = JSON.parse(open(key, fs.readFileSync(file, 'utf8'), AAD));
      if (state?.v !== 1 || !Array.isArray(state.groups)) throw new Error('invalid Buddy group entitlements');
      return state.groups;
    } catch (cause) {
      if (cause.code === 'ENOENT') return [];
      throw new BuddyStorageError(cause);
    }
  }

  function write(groups) {
    try {
      if (fs.mkdirSync(dir, { recursive: true, mode: 0o700 })) syncDir(path.dirname(dir));
      atomicWrite(file, seal(key, JSON.stringify({ v: 1, groups }), AAD), 0o600);
    } catch (cause) { throw new BuddyStorageError(cause); }
  }

  const active = group => group && !group.closed && group.expiresAt > now() && ownerExists(group.ownerUid);

  function groupOf(uid) {
    return read().find(group => group.ownerUid === uid) || null;
  }

  function memberCycle(uid) {
    for (const group of read()) {
      if (!active(group)) continue;
      const membership = membershipOf(group, uid);
      if (membership) return { ...groupCycle(group), membershipId: membership.id };
    }
    return null;
  }

  function set(ownerUid, expectedRevision, options, checkLimit) {
    const groups = read();
    const current = groups.find(group => group.ownerUid === ownerUid);
    if ((current?.revision || null) !== expectedRevision) return { code: 'group-changed', current };
    if (options.close) {
      if (!current || current.closed) return { code: 'group-not-found', current };
      current.closed = true;
      current.members = [];
      current.revision = randomUUID();
      write(groups);
      return { current };
    }

    const { expiresAt, limit, members } = options;
    const activeCycle = active(current);
    if (options.start !== !activeCycle) return { code: 'group-changed', current };
    const assigned = new Set(groups.filter(group => group !== current && active(group)).flatMap(group => group.members.map(member => member.uid)));
    if (members.some(uid => assigned.has(uid))) return { code: 'group-member-assigned', current };
    if (activeCycle && !checkLimit(groupCycle(current), limit)) return { code: 'group-below-use', current };

    const next = {
      id: activeCycle ? current.id : randomUUID(), ownerUid,
      startsAt: activeCycle ? current.startsAt : now(), expiresAt, limit,
      revision: randomUUID(),
      members: members.map(uid => activeCycle && membershipOf(current, uid) || { uid, id: randomUUID() })
    };
    write([...groups.filter(group => group !== current), next]);
    return { current: next };
  }

  function leave(uid) {
    const groups = read();
    const group = groups.find(item => active(item) && membershipOf(item, uid));
    if (!group) return;
    group.members = group.members.filter(member => member.uid !== uid);
    group.revision = randomUUID();
    write(groups);
  }

  function removeMember(ownerUid, uid, revision) {
    const groups = read();
    const current = groups.find(group => group.ownerUid === ownerUid);
    if (!active(current)) return { code: 'group-not-found', current };
    if (current.revision !== revision) return { code: 'group-changed', current };
    if (membershipOf(current, uid)) {
      current.members = current.members.filter(member => member.uid !== uid);
      current.revision = randomUUID();
      write(groups);
    }
    return { current };
  }

  function removeUser(uid) {
    const groups = read();
    const next = groups.filter(group => group.ownerUid !== uid);
    let changed = next.length !== groups.length;
    for (const group of next) {
      if (!membershipOf(group, uid)) continue;
      group.members = group.members.filter(member => member.uid !== uid);
      group.revision = randomUUID();
      changed = true;
    }
    if (changed) write(next);
  }

  return { active, groupOf, memberCycle, set, leave, removeMember, removeUser };
}
