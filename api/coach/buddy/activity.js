const RETENTION = 30 * 24 * 60 * 60 * 1000;
const CONVERSATION_GAP = 30 * 60 * 1000;

export const isBuddyRating = value => value === 'useful' || value === 'not-useful';
const entries = state => Array.isArray(state.activity) ? state.activity : [];
const hasCompleted = (row, at) => Number.isSafeInteger(row?.completedAt) && row.completedAt <= at;
const lastActivityAt = (row, at = Infinity) => hasCompleted(row, at) ? Math.max(row.createdAt, row.completedAt) : row.createdAt;

export function startActivity(state, requestId, kind, createdAt) {
  const activity = entries(state);
  const previousChat = activity.findLast(row => row?.kind === 'chat');
  const conversationStarted = kind === 'chat' && (!previousChat || createdAt - previousChat.createdAt >= CONVERSATION_GAP);
  state.activity = [...activity, { requestId, createdAt, kind, conversationStarted }];
}

export function finishActivity(state, requestId, completedAt) {
  const row = entries(state).find(item => item?.requestId === requestId);
  if (row) row.completedAt = completedAt;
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
  current(state, at).find(row => row.requestId === requestId && hasCompleted(row, at));

export function presentMessage(message, entry) {
  return entry ? { ...message, feedback: isBuddyRating(entry.rating) ? entry.rating : null } : message;
}

export function presentHistory(state, at) {
  const finished = new Map(current(state, at).filter(row => hasCompleted(row, at)).map(row => [row.requestId, row]));
  return state.history.map(message => presentMessage(message, finished.get(message.requestId)));
}

export function projectActivity(state, at) {
  return current(state, at).filter(row => row.kind === 'chat' || row.kind === 'analysis').map(row => ({
    createdAt: row.createdAt,
    kind: row.kind,
    conversationStarted: row.conversationStarted === true,
    ...(hasCompleted(row, at) ? {
      completedAt: row.completedAt,
      ...(isBuddyRating(row.rating) ? { rating: row.rating } : {}),
    } : {}),
  }));
}
