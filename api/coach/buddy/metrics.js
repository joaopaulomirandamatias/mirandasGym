const WINDOW_MS = 30 * 86_400_000;
const MIN_ACCOUNTS = 3;
const visible = (count, accounts) => count === 0 || accounts >= MIN_ACCOUNTS;

function countAccount(rows, inWindow) {
  let chatActive = false;
  let conversationsStarted = 0, repliesCompleted = 0, useful = 0, notUseful = 0;
  for (const row of rows) {
    if (row.kind !== 'chat' && row.kind !== 'analysis') continue;
    const completed = inWindow(row.completedAt);
    if (row.kind === 'chat') {
      const created = inWindow(row.createdAt);
      chatActive ||= created || completed;
      if (created && row.conversationStarted === true) conversationsStarted++;
      if (completed) repliesCompleted++;
    }
    if (completed && row.rating === 'useful') useful++;
    if (completed && row.rating === 'not-useful') notUseful++;
  }
  return { chatActive, conversationsStarted, repliesCompleted, useful, notUseful };
}

async function measureBuddyMetrics({ accountIds, readActivity, generatedAt }) {
  const from = generatedAt - WINDOW_MS;
  const inWindow = at => Number.isSafeInteger(at) && at >= from && at <= generatedAt;
  const counts = new Map();
  for (const id of new Set(accountIds())) {
    try {
      const account = countAccount(await readActivity(id, generatedAt), inWindow);
      if (account.chatActive || account.useful || account.notUseful) counts.set(id, account);
    } catch {
      counts.set(id, null);
    }
  }

  // A read may outlive account deletion. Aggregate only counts for accounts that still exist.
  let partial = false;
  let conversationsStarted = 0, repliesCompleted = 0, useful = 0, notUseful = 0;
  let chatAccounts = 0, starters = 0, responders = 0, voters = 0, usefulVoters = 0, notUsefulVoters = 0;
  for (const id of new Set(accountIds())) {
    const account = counts.get(id);
    if (account === null) partial = true;
    if (!account) continue;
    conversationsStarted += account.conversationsStarted;
    repliesCompleted += account.repliesCompleted;
    useful += account.useful;
    notUseful += account.notUseful;
    if (account.chatActive) chatAccounts++;
    if (account.conversationsStarted) starters++;
    if (account.repliesCompleted) responders++;
    if (account.useful || account.notUseful) voters++;
    if (account.useful) usefulVoters++;
    if (account.notUseful) notUsefulVoters++;
  }

  const usage = chatAccounts >= MIN_ACCOUNTS && visible(conversationsStarted, starters) && visible(repliesCompleted, responders)
    ? { conversationsStarted, repliesCompleted } : null;
  const usefulness = voters >= MIN_ACCOUNTS && visible(useful, usefulVoters) && visible(notUseful, notUsefulVoters)
    ? { rated: useful + notUseful, useful } : null;
  return { generatedAt, from, partial, usage, usefulness };
}

export function createBuddyMetrics({ accountIds, readActivity, now = Date.now }) {
  let pending;
  return () => {
    pending ??= measureBuddyMetrics({ accountIds, readActivity, generatedAt: now() }).finally(() => { pending = undefined; });
    return pending;
  };
}
