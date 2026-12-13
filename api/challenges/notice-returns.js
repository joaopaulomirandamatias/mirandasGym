import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';
import { ChallengeError, LIMITS } from './limits.js';

const DAY = 86_400_000;
export const NOTICE_RETURN_WINDOW = 7 * DAY;
const RECEIPT_TTL = 2 * DAY;
const HISTORY_TTL = 30 * DAY;
const MAX_TICKETS = 2000;
const MAX_SOURCES = 12_000;
const MAX_EPISODES = 6000;
const MIN_PEOPLE = 3;
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isInteger = value => Number.isSafeInteger(value) && value >= 0;
const isInstant = value => isInteger(value) && value < 8.64e15;
const isKey = value => typeof value === 'string' && /^[A-Za-z0-9_:.|-]{1,256}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const unavailable = () => new ChallengeError(503, 'challenge-storage', 'Os dados de retorno aos desafios estão indisponíveis.');
const sameScope = (a, b) => a.challengeId === b.challengeId && a.userId === b.userId && a.joinedAt === b.joinedAt;

function validScope(row) {
  return row && isId(row.challengeId) && isId(row.userId) && isInstant(row.joinedAt) && isInteger(row.epoch) &&
    Array.isArray(row.actorIds) && row.actorIds.length <= LIMITS.maxMembers &&
    [...row.actorIds].every(isId) && new Set(row.actorIds).size === row.actorIds.length;
}

function validProof(proof) {
  if (!proof || Object.getPrototypeOf(proof) !== Object.prototype) return false;
  if (proof.kind === 'inbox') return Object.keys(proof).length === 2 && isId(proof.eventId);
  return proof.kind === 'weekly' && Object.keys(proof).length === 4 &&
    typeof proof.weekStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(proof.weekStart) &&
    ['checkin-approved', 'collective-milestone'].includes(proof.candidateKind) && isInteger(proof.candidateEpoch);
}

function boundedList(rows, limit, validate) {
  return Array.isArray(rows) && rows.length <= limit && rows.every(validate);
}

function read(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state?.version !== 1 ||
      !boundedList(state.tickets, MAX_TICKETS, row => validScope(row) && isHash(row.hash) && isInstant(row.issuedAt) && validProof(row.proof)) ||
      !boundedList(state.sources, MAX_SOURCES, row => validScope(row) && isHash(row.hash) && isInstant(row.seenAt)) ||
      !boundedList(state.episodes, MAX_EPISODES, row => validScope(row) && isInstant(row.openedAt))) throw unavailable();
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, tickets: [], sources: [], episodes: [] };
    throw unavailable();
  }
}

export function createNoticeReturns({ dataDir, now = Date.now }) {
  const directory = path.join(dataDir, 'challenges');
  const file = path.join(directory, 'notice-returns.json');
  let storage;
  const state = () => storage ??= read(file);

  function commit(next) {
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      atomicWrite(file, JSON.stringify(next), 0o600);
    } catch {
      throw unavailable();
    }
    storage = next;
  }

  function fresh(at) {
    const previous = state();
    return {
      version: 1,
      tickets: previous.tickets.filter(row => row.issuedAt + RECEIPT_TTL > at),
      sources: previous.sources.filter(row => row.seenAt + HISTORY_TTL > at),
      episodes: previous.episodes.filter(row => row.openedAt + HISTORY_TTL > at),
    };
  }

  function commitIfShrunk(next) {
    if (next.tickets.length !== storage.tickets.length || next.sources.length !== storage.sources.length ||
        next.episodes.length !== storage.episodes.length) commit(next);
  }

  const prune = () => commitIfShrunk(fresh(now()));

  function record(next, scope, key, at) {
    const source = hash(key);
    const ownSources = next.sources.filter(row => sameScope(row, scope));
    if (ownSources.some(row => row.hash === source) || ownSources.length >= 120 || next.sources.length >= MAX_SOURCES) return false;
    // Remember even openings that arrive during an existing window. A retry of that source
    // after the window closes must not become a new episode.
    next.sources.push({ ...scope, hash: source, seenAt: at });
    if (next.episodes.length >= MAX_EPISODES ||
        next.episodes.some(row => sameScope(row, scope) && row.openedAt + NOTICE_RETURN_WINDOW > at)) return false;
    next.episodes.push({ ...scope, openedAt: at });
    return true;
  }

  function open({ challengeId, userId, key, actorIds, joinedAt, epoch }) {
    const scope = { challengeId, userId, actorIds, joinedAt, epoch };
    if (!validScope(scope) || !isKey(key)) return false;
    const at = now();
    if (joinedAt > at) return false;
    const next = fresh(at);
    const sourcesBefore = next.sources.length;
    const recorded = record(next, { ...scope, actorIds: [...actorIds] }, key, at);
    if (next.sources.length !== sourcesBefore) commit(next);
    return recorded;
  }

  function issue({ challengeId, userId, proof, actorIds, joinedAt, epoch }) {
    const scope = { challengeId, userId, actorIds, joinedAt, epoch };
    if (!validScope(scope) || !validProof(proof)) return null;
    const issuedAt = now();
    if (joinedAt > issuedAt) return null;
    const next = fresh(issuedAt);
    if (next.tickets.length >= MAX_TICKETS || next.tickets.filter(row => sameScope(row, scope)).length >= 12) return null;
    const receipt = randomBytes(32).toString('base64url');
    next.tickets.push({ ...scope, actorIds: [...actorIds], proof: { ...proof }, hash: hash(receipt), issuedAt });
    commit(next);
    return receipt;
  }

  function redeem({ challengeId, userId, receipt }, validate) {
    if (!isId(challengeId) || !isId(userId) || typeof receipt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(receipt)) return false;
    const at = now();
    const next = fresh(at);
    const receiptHash = hash(receipt);
    const index = next.tickets.findIndex(row => row.challengeId === challengeId && row.userId === userId && row.hash === receiptHash);
    if (index === -1) return false;
    const [{ proof, actorIds, joinedAt, epoch }] = next.tickets.splice(index, 1);
    const result = validate({ challengeId, userId, proof: { ...proof }, actorIds: [...actorIds], joinedAt, epoch });
    const recorded = !!result && isKey(result.key) && result.joinedAt === joinedAt && result.epoch === epoch &&
      Array.isArray(result.actorIds) && result.actorIds.length === actorIds.length && actorIds.every(id => result.actorIds.includes(id)) &&
      record(next, { challengeId, userId, actorIds, joinedAt, epoch }, result.key, at);
    commit(next);
    return recorded;
  }

  function purge({ challengeId, userId, otherUserId } = {}) {
    if ((!challengeId && !userId) || (challengeId !== undefined && !isId(challengeId)) ||
        (userId !== undefined && !isId(userId)) || (otherUserId !== undefined && (!userId || !isId(otherUserId) || userId === otherUserId))) return;
    const remove = row => {
      if (challengeId && row.challengeId !== challengeId) return false;
      if (otherUserId) return (row.userId === userId && row.actorIds.includes(otherUserId)) ||
        (row.userId === otherUserId && row.actorIds.includes(userId));
      return userId === undefined || row.userId === userId || row.actorIds.includes(userId);
    };
    const next = fresh(now());
    next.tickets = next.tickets.filter(row => !remove(row));
    next.sources = next.sources.filter(row => !remove(row));
    next.episodes = next.episodes.filter(row => !remove(row));
    commitIfShrunk(next);
  }

  function report(resolve) {
    const at = now();
    let eligible = 0, returned = 0;
    const eligibleAccounts = new Set(), returnedAccounts = new Set(), absentAccounts = new Set();
    for (const episode of state().episodes) {
      if (episode.openedAt + NOTICE_RETURN_WINDOW > at || episode.openedAt + HISTORY_TTL <= at) continue;
      const result = resolve({ ...episode, actorIds: [...episode.actorIds] });
      if (!result || result.activeAccounts < MIN_PEOPLE) continue;
      eligible++;
      eligibleAccounts.add(episode.userId);
      if (result.returned) {
        returned++;
        returnedAccounts.add(episode.userId);
      } else {
        absentAccounts.add(episode.userId);
      }
    }
    if (eligibleAccounts.size < MIN_PEOPLE || (returned > 0 && returnedAccounts.size < MIN_PEOPLE) ||
        (eligible > returned && absentAccounts.size < MIN_PEOPLE)) return null;
    return { eligible, returned };
  }

  return { open, issue, redeem, purge, prune, report };
}
