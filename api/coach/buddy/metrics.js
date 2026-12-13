import { reportCreditAudit } from './credit-audit.js';

const WINDOW_MS = 30 * 86_400_000;
const CONVERSATION_IDLE_MS = 30 * 60_000;
const MIN_ACCOUNTS = 3;
const visible = (count, accounts) => !count || accounts >= MIN_ACCOUNTS;
const count = value => Number.isSafeInteger(value) && value >= 0;
const safeTotal = sum => sum <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sum) : null;
const micros = (nanos, count = 1) => safeTotal((nanos + 500n * BigInt(count)) / (1000n * BigInt(count)));

const emptyCost = () => ({
  attempts: 0, measured: 0, priced: 0, nanos: 0n,
  input: 0n, output: 0n, cachedInput: 0n, cacheWrite: 0n, missingCachedInput: 0, missingCacheWrite: 0,
  closed: 0, closedPriced: 0, closedNanos: 0n,
});

function measuredUsage(provider, generatedAt) {
  const usage = provider.usage;
  if (!count(usage?.observedAt) || usage.observedAt < provider.dispatchedAt || usage.observedAt > generatedAt ||
      !count(usage.inputTokens) || !count(usage.outputTokens)) return null;
  return usage;
}

function knownPrice(provider, usage) {
  return usage && count(provider.price?.costNanoUsd) ? BigInt(provider.price.costNanoUsd) : null;
}

function recordAttempt(cost, provider, generatedAt) {
  cost.attempts++;
  const usage = measuredUsage(provider, generatedAt);
  const price = knownPrice(provider, usage);
  if (price !== null) {
    cost.priced++;
    cost.nanos += price;
  }
  if (!usage) return;
  cost.measured++;
  cost.input += BigInt(usage.inputTokens);
  cost.output += BigInt(usage.outputTokens);
  if (count(usage.cachedInputTokens)) cost.cachedInput += BigInt(usage.cachedInputTokens);
  else cost.missingCachedInput++;
  if (count(usage.cacheWriteTokens)) cost.cacheWrite += BigInt(usage.cacheWriteTokens);
  else cost.missingCacheWrite++;
}

function recordClosed(cost, rows, inWindow, generatedAt) {
  const starts = rows.filter(row => row.conversationStarted === true);
  if (starts.length !== 1 || !inWindow(starts[0].createdAt)) return;
  const firstAt = starts[0].createdAt;
  const idleSince = generatedAt - CONVERSATION_IDLE_MS;
  if (!rows.every(row => count(row.createdAt) && row.createdAt >= firstAt && row.createdAt <= idleSince &&
      count(row.providerSettledAt) && row.providerSettledAt >= row.createdAt && row.providerSettledAt <= generatedAt &&
      (!row.provider || (count(row.provider.dispatchedAt) && row.provider.dispatchedAt >= row.createdAt &&
        row.provider.dispatchedAt <= row.providerSettledAt)))) return;
  const prices = rows.filter(row => row.provider).map(({ provider }) => knownPrice(provider, measuredUsage(provider, generatedAt)));
  if (!prices.length) return;
  cost.closed++;
  if (prices.includes(null)) return;
  cost.closedPriced++;
  cost.closedNanos += prices.reduce((sum, price) => sum + price, 0n);
}

function countAccount(rows, inWindow, generatedAt) {
  let chatActive = false;
  let conversationsStarted = 0, repliesCompleted = 0, useful = 0, notUseful = 0;
  const cost = emptyCost();
  const conversations = new Map();
  for (const row of rows) {
    if (row.kind !== 'chat' && row.kind !== 'analysis') continue;
    const completed = inWindow(row.completedAt);
    if (row.kind === 'chat') {
      const created = inWindow(row.createdAt);
      chatActive ||= created || completed;
      if (created && row.conversationStarted === true) conversationsStarted++;
      if (completed) repliesCompleted++;
      if (typeof row.conversationId === 'string' && row.conversationId) {
        if (!conversations.has(row.conversationId)) conversations.set(row.conversationId, []);
        conversations.get(row.conversationId).push(row);
      }
    }
    if (completed && row.rating === 'useful') useful++;
    if (completed && row.rating === 'not-useful') notUseful++;
    if (inWindow(row.provider?.dispatchedAt)) recordAttempt(cost, row.provider, generatedAt);
  }
  for (const conversation of conversations.values()) recordClosed(cost, conversation, inWindow, generatedAt);
  return { chatActive, conversationsStarted, repliesCompleted, useful, notUseful, cost };
}

function costReport(costs) {
  const total = emptyCost();
  const counts = Object.fromEntries(Object.keys(total).map(field => [field, 0]));
  let unmeasured = 0, unpriced = 0, closedUnpriced = 0;
  for (const cost of costs) {
    for (const field of Object.keys(total)) {
      total[field] += cost[field];
      if (cost[field]) counts[field]++;
    }
    if (cost.attempts > cost.measured) unmeasured++;
    if (cost.attempts > cost.priced) unpriced++;
    if (cost.closed > cost.closedPriced) closedUnpriced++;
  }
  if (counts.attempts < MIN_ACCOUNTS) return null;
  const showMeasured = visible(total.measured, counts.measured) && visible(total.attempts - total.measured, unmeasured);
  const showPriced = visible(total.priced, counts.priced) && visible(total.attempts - total.priced, unpriced);
  const showClosedPriced = visible(total.closedPriced, counts.closedPriced) && visible(total.closed - total.closedPriced, closedUnpriced);
  const input = visible(total.input, counts.input) ? safeTotal(total.input) : null;
  const output = visible(total.output, counts.output) ? safeTotal(total.output) : null;
  const cachedInput = !total.missingCachedInput && visible(total.cachedInput, counts.cachedInput) ? safeTotal(total.cachedInput) : null;
  const cacheWrite = !total.missingCacheWrite && visible(total.cacheWrite, counts.cacheWrite) ? safeTotal(total.cacheWrite) : null;
  return {
    attempts: total.attempts,
    measuredAttempts: showMeasured ? total.measured : null,
    pricedAttempts: showPriced ? total.priced : null,
    estimatedUsdMicros: showPriced && total.priced && visible(total.nanos, counts.nanos) ? micros(total.nanos) : null,
    tokens: showMeasured && total.measured && input !== null && output !== null ? { input, output, cachedInput, cacheWrite } : null,
    conversations: counts.closed >= MIN_ACCOUNTS ? {
      closed: total.closed,
      priced: showClosedPriced ? total.closedPriced : null,
      averageUsdMicros: showClosedPriced && total.closedPriced && visible(total.closedNanos, counts.closedNanos)
        ? micros(total.closedNanos, total.closedPriced) : null,
    } : null,
  };
}

async function measureBuddyMetrics({ accountIds, readEvidence, generatedAt, pricingConfigured }) {
  const from = generatedAt - WINDOW_MS;
  const inWindow = at => Number.isSafeInteger(at) && at >= from && at <= generatedAt;
  const counts = new Map();
  for (const id of new Set(accountIds())) {
    try {
      const { activity, creditRows = [], creditPartial = false } = await readEvidence(id, generatedAt);
      const account = countAccount(activity, inWindow, generatedAt);
      if (account.chatActive || account.useful || account.notUseful || account.cost.attempts || creditRows.length || creditPartial) {
        counts.set(id, { ...account, creditRows, creditPartial });
      }
    } catch {
      counts.set(id, null);
    }
  }

  // A read may outlive account deletion. Aggregate only counts for accounts that still exist.
  let partial = false;
  const costs = [];
  const creditAccounts = [];
  let conversationsStarted = 0, repliesCompleted = 0, useful = 0, notUseful = 0;
  let chatAccounts = 0, starters = 0, responders = 0, voters = 0, usefulVoters = 0, notUsefulVoters = 0;
  for (const id of new Set(accountIds())) {
    const account = counts.get(id);
    if (account === null) partial = true;
    if (!account) continue;
    if (account.creditPartial) partial = true;
    if (account.creditRows.length) creditAccounts.push([id, account.creditRows]);
    if (account.cost.attempts) costs.push(account.cost);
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
  return { generatedAt, from, partial, usage, usefulness, pricingConfigured, cost: costReport(costs),
    creditReconciliation: reportCreditAudit(creditAccounts) };
}

export function createBuddyMetrics({ accountIds, readActivity,
  readEvidence = async (id, at) => ({ activity: await readActivity(id, at) }), now = Date.now, pricingConfigured = false }) {
  let pending;
  return () => {
    pending ??= measureBuddyMetrics({ accountIds, readEvidence, generatedAt: now(), pricingConfigured: pricingConfigured === true })
      .finally(() => { pending = undefined; });
    return pending;
  };
}
