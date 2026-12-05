import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../../durable.js';
import { deriveKey, open, seal } from '../../integrations/crypto.js';
import { BuddyStorageError } from './store.js';

const AAD = 'buddy-friends:v1';
const membershipOf = (group, uid) => group.members.find(member => member.uid === uid);
export const groupCycle = group => ({ kind: 'group', ownerId: group.id, startsAt: group.startsAt,
  expiresAt: group.expiresAt, buddyCredits: group.limit, ownerUid: group.ownerUid, scopeId: group.id,
  ownerIsMember: !!membershipOf(group, group.ownerUid) });

export function createBuddyFriends({ dir, secret, now, ownerExists, paidCycle = () => null,
  paidGroupLocked = () => false, sharedTopupLocked = () => false }) {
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

  const exists = group => group && !group.closed && ownerExists(group.ownerUid);
  const anchored = group => exists(group) && paidGroupLocked(group.ownerUid, group.id);
  function currentCycle(group) {
    if (!exists(group)) return null;
    const paid = paidCycle(group.ownerUid, group.id);
    if (paid) return { ...groupCycle(group), ...paid, ownerId: paid.billingId };
    return group.expiresAt > now() ? groupCycle(group) : null;
  }
  const active = group => !!currentCycle(group);
  const holdsMembership = group => active(group) || anchored(group);

  function groupOf(uid) {
    return read().find(group => group.ownerUid === uid) || null;
  }

  function canSubscribe(uid) {
    const groups = read();
    const group = groups.find(item => item.ownerUid === uid);
    if (!exists(group)) return null;
    const accounts = new Set(group.members.map(member => member.uid));
    const conflict = groups.some(other => other !== group && holdsMembership(other) && other.members.some(member => accounts.has(member.uid)));
    return conflict ? null : group.id;
  }

  function ownsGroup(uid, id) {
    const group = groupOf(uid);
    return exists(group) && group.id === id;
  }

  function memberCycle(uid) {
    for (const group of read()) {
      const cycle = currentCycle(group);
      if (!cycle) continue;
      const membership = membershipOf(group, uid);
      if (membership) return { ...cycle, membershipId: membership.id };
    }
    return null;
  }

  function set(ownerUid, expectedRevision, options, checkLimit) {
    const groups = read();
    const current = groups.find(group => group.ownerUid === ownerUid);
    if ((current?.revision || null) !== expectedRevision) return { code: 'group-changed', current };
    if (options.close) {
      if (!current || current.closed) return { code: 'group-not-found', current };
      if (anchored(current)) return { code: 'group-billing-active', current };
      if (sharedTopupLocked(current)) return { code: 'group-topups-active', current };
      current.closed = true;
      current.members = [];
      current.revision = randomUUID();
      write(groups);
      return { current };
    }

    const { expiresAt, limit, members } = options;
    const funded = currentCycle(current);
    const activeCycle = !!funded;
    if (options.start !== !activeCycle) return { code: 'group-changed', current };
    const locked = anchored(current);
    if (locked && (!funded || limit !== funded.buddyCredits || expiresAt !== funded.expiresAt)) return { code: 'group-billing-active', current };
    const assigned = new Set(groups.filter(group => group !== current && holdsMembership(group)).flatMap(group => group.members.map(member => member.uid)));
    if (members.some(uid => assigned.has(uid))) return { code: 'group-member-assigned', current };
    if (activeCycle && !locked && !checkLimit(funded, limit)) return { code: 'group-below-use', current };

    const keepScope = activeCycle || (exists(current) && sharedTopupLocked(current));
    const next = {
      id: keepScope ? current.id : randomUUID(), ownerUid,
      startsAt: activeCycle ? current.startsAt : now(), expiresAt: locked ? current.expiresAt : expiresAt,
      limit: locked ? current.limit : limit,
      revision: randomUUID(),
      members: members.map(uid => activeCycle && membershipOf(current, uid) || { uid, id: randomUUID() })
    };
    write([...groups.filter(group => group !== current), next]);
    return { current: next };
  }

  function leave(uid) {
    const groups = read();
    const group = groups.find(item => holdsMembership(item) && membershipOf(item, uid));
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

  return { active, currentCycle, canSubscribe, ownsGroup, groupOf, memberCycle, set, leave, removeMember, removeUser };
}
