const RETENTION = 30 * 24 * 60 * 60 * 1000;
const CONVERSATION_GAP = 30 * 60 * 1000;

export const isBuddyRating = value => value === 'useful' || value === 'not-useful';
const entries = state => Array.isArray(state.activity) ? state.activity : [];
const through = (time, at) => Number.isSafeInteger(time) && time <= at;
const hasCompleted = (row, at) => through(row?.completedAt, at);
const canRate = (row, at) => hasCompleted(row, at) && row.completedAt >= at - RETENTION;
const lastActivityAt = (row, at = Infinity) => Math.max(...[
  row.createdAt, row.completedAt, row.provider?.dispatchedAt, row.provider?.usage?.observedAt, row.providerSettledAt,
].filter(time => through(time, at)));

export function startActivity(state, requestId, kind, createdAt) {
  const activity = entries(state);
  const previousChat = activity.findLast(row => row?.kind === 'chat');
  const conversationStarted = kind === 'chat' && (!previousChat || createdAt - previousChat.createdAt >= CONVERSATION_GAP);
  const conversationId = kind === 'chat' ? (conversationStarted ? requestId : previousChat?.conversationId) : undefined;
  state.activity = [...activity, { requestId, createdAt, kind, conversationStarted, ...(conversationId ? { conversationId } : {}) }];
}

export function finishActivity(state, requestId, completedAt) {
  const row = entries(state).find(item => item?.requestId === requestId);
  if (row) row.completedAt = completedAt;
}

export function recordProviderActivity(state, requestId, provider, settledAt) {
  const row = entries(state).find(item => item?.requestId === requestId);
  if (!row) return false;
  if (provider) row.provider = provider;
  if (settledAt !== undefined) row.providerSettledAt = settledAt;
  return true;
}

export function pruneActivity(state, at) {
  if (state.activity === undefined) return;
  const remaining = entries(state).filter(row => row && lastActivityAt(row) >= at - RETENTION);
  if (remaining.length) state.activity = remaining;
  else delete state.activity;
}

const current = (state, at) => entries(state).filter(row =>
  Number.isSafeInteger(row?.createdAt) && row.createdAt <= at && lastActivityAt(row, at) >= at - RETENTION);

export const activityEntry = (state, requestId, at) =>
  current(state, at).find(row => row.requestId === requestId && canRate(row, at));

export function presentMessage(message, entry) {
  return entry ? { ...message, feedback: isBuddyRating(entry.rating) ? entry.rating : null } : message;
}

export function presentHistory(state, at) {
  const finished = new Map(current(state, at).filter(row => canRate(row, at)).map(row => [row.requestId, row]));
  return state.history.map(message => presentMessage(message, finished.get(message.requestId)));
}

export function projectActivity(state, at) {
  return current(state, at).filter(row => row.kind === 'chat' || row.kind === 'analysis').map(row => ({
    createdAt: row.createdAt,
    kind: row.kind,
    conversationStarted: row.conversationStarted === true,
    ...(row.conversationId ? { conversationId: row.conversationId } : {}),
    ...(through(row.providerSettledAt, at) ? { providerSettledAt: row.providerSettledAt } : {}),
    ...(through(row.provider?.dispatchedAt, at) ? {
      provider: {
        dispatchedAt: row.provider.dispatchedAt,
        ...(through(row.provider.usage?.observedAt, at) ? {
          usage: row.provider.usage,
          ...(row.provider.price ? { price: row.provider.price } : {}),
        } : {}),
      },
    } : {}),
    ...(hasCompleted(row, at) ? {
      completedAt: row.completedAt,
      ...(canRate(row, at) && isBuddyRating(row.rating) ? { rating: row.rating } : {}),
    } : {}),
  }));
}
