import { ChallengeError } from './limits.js';

const PAGE = 25;
const publicationIdPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

export const ACHIEVEMENTS = Object.freeze({
  days7: '7 dias de treino',
  days15: '15 dias de treino',
  days30: '30 dias de treino',
  hours10: '10 horas de treino',
  'individual-goal': 'Meta individual atingida',
  'collective-goal': 'Meta coletiva atingida',
});

export const isAchievement = key => typeof key === 'string' && Object.hasOwn(ACHIEVEMENTS, key);
const isPublicationId = id => typeof id === 'string' && publicationIdPattern.test(id);
export const muralPublication = (policy, key) => policy?.mural?.find(row => row.key === key);

export function validMuralPolicy({ mural }) {
  return mural === undefined || (Array.isArray(mural) && mural.length <= Object.keys(ACHIEVEMENTS).length &&
    mural.every(row => row && isAchievement(row.key) &&
    (row.id === undefined || (isPublicationId(row.id) && Number.isSafeInteger(row.createdAt) && row.createdAt >= 0))) &&
    new Set(mural.map(row => row.key)).size === mural.length);
}

function muralItem(publication, authorName, mine) {
  return { id: publication.id, key: publication.key, label: ACHIEVEMENTS[publication.key], author: { name: authorName }, mine };
}

export function createAchievementWallRoutes({ guard, json, readPolicies, contextFor, canSee, userById, publish, withdraw, requirePublicationRules }) {
  const unavailable = () => new ChallengeError(404, 'challenge-not-found', 'Desafio ou publicação indisponível.');
  const invalid = () => new ChallengeError(400, 'challenge-achievement-invalid', 'Confira os dados da conquista.');

  return {
    'GET /api/challenges/achievements': guard('read', ({ id, userId, context, query, res }) => {
      const publicationId = query.get('publicationId');
      const offset = Number(query.get('offset') || 0);
      if ([...query.keys()].some(key => !['id', 'publicationId', 'offset'].includes(key)) ||
        (query.has('publicationId') && (!isPublicationId(publicationId) || query.has('offset'))) ||
        !Number.isSafeInteger(offset) || offset < 0) throw invalid();

      const policies = readPolicies().filter(row => row.challengeId === id);
      const membership = new Map();
      function authorView(authorId) {
        if (!membership.has(authorId)) {
          const user = userById(authorId);
          const viewingOwn = authorId === userId;
          const profile = user && !user.disabled && (viewingOwn || canSee({ challengeId: id, viewerId: userId, authorId }))
            ? (viewingOwn ? context : contextFor(id, authorId)) : null;
          membership.set(authorId, profile && { name: user.name || 'Participante', earned: new Set(profile.achievements) });
        }
        return membership.get(authorId);
      }

      const publications = policies.flatMap(policy => (policy.mural ?? []).flatMap(row =>
        row.id && (!publicationId || row.id === publicationId) ? [{ row, authorId: policy.userId }] : []));
      publications.sort((left, right) => right.row.createdAt - left.row.createdAt || left.row.id.localeCompare(right.row.id));
      let seen = 0;
      const items = [];
      for (const { row, authorId } of publications) {
        const author = authorView(authorId);
        if (!author?.earned.has(row.key)) continue;
        if (seen++ < offset) continue;
        items.push(muralItem(row, author.name, authorId === userId));
        if (items.length > PAGE) break;
      }
      if (publicationId) {
        if (!items.length) throw unavailable();
        return json(res, 200, { item: items[0] });
      }

      const own = policies.find(policy => policy.userId === userId);
      const earned = new Set(context.achievements);
      const ownAchievements = Object.entries(ACHIEVEMENTS).flatMap(([key, label]) => {
        const publicationId = muralPublication(own, key)?.id ?? null;
        return earned.has(key) || publicationId ? [{ key, label, earned: earned.has(key), publicationId }] : [];
      });
      return json(res, 200, { items: items.slice(0, PAGE), nextOffset: items.length > PAGE ? offset + PAGE : null, ownAchievements });
    }),
    'POST /api/challenges/achievements': guard('share', ({ id, user, userId, context, body, res }) => {
      if (Object.keys(body).length !== 2 || !isAchievement(body.achievement)) throw invalid();
      if (!context.achievements.includes(body.achievement)) {
        throw new ChallengeError(409, 'challenge-achievement-unearned', 'A conquista ainda não foi atingida.');
      }
      if (!requirePublicationRules(user, res)) return;
      const row = publish(id, userId, body.achievement);
      return json(res, 200, { item: muralItem(row, userById(userId)?.name || 'Participante', true) });
    }, true),
    'DELETE /api/challenges/achievements': guard('write', ({ id, userId, query, res }) => {
      const publicationId = query.get('publicationId');
      if (!isPublicationId(publicationId) || [...query.keys()].some(key => !['id', 'publicationId'].includes(key))) throw invalid();
      if (!withdraw(id, userId, publicationId)) throw unavailable();
      return json(res, 200, { ok: true });
    }),
  };
}
