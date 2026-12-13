const RETENTION_MS = 30 * 86_400_000;
const WALLETS = ['manual', 'individual', 'individual-extra', 'trainer', 'trainer-extra', 'group', 'group-extra', 'friends'];
const STATUSES = ['matched', 'pending', 'discrepancies', 'unverifiable'];
const LOCAL_WALLETS = new Set(['manual', 'individual-extra']);
const MIN_ACCOUNTS = 3;

export function creditWallet(cycle, sponsor, topupId) {
  if (!sponsor) return topupId ? 'individual-extra' : 'manual';
  if (sponsor.kind === 'subscription') return 'individual';
  if (sponsor.kind === 'group') {
    if (sponsor.extra) return 'group-extra';
    return cycle.billingId ? 'group' : 'friends';
  }
  return sponsor.extra ? 'trainer-extra' : 'trainer';
}

export function startCreditAudit(state, request, wallet, price) {
  (state.creditDecisions ??= []).push({ requestId: request.id, createdAt: request.createdAt, wallet, price,
    ...(request.sponsor ? { sponsor: request.sponsor } : {}), ...(request.topupId ? { orderId: request.topupId } : {}) });
}

export function settleCreditRequest(state, request, status, at) {
  Object.assign(request, { status, settledAt: at });
  const decision = state.creditDecisions?.find(row => row.requestId === request.id);
  if (decision) Object.assign(decision, { settledAt: at, expected: status === 'done' ? decision.price : 0 });
}

export function recordLocalDebit(state, requestId, debit, at) {
  (state.creditDebits ??= []).push({ requestId, ...debit, at });
}

export function pruneCreditAudit(state, at) {
  if (state.creditDecisions) {
    state.creditDecisions = state.creditDecisions.filter(row => row.createdAt >= at - RETENTION_MS);
    if (!state.creditDecisions.length) delete state.creditDecisions;
  }
  if (state.creditDebits) {
    state.creditDebits = state.creditDebits.filter(row => row.at >= at - RETENTION_MS);
    if (!state.creditDebits.length) delete state.creditDebits;
  }
}

function expectedDebit(row, at, reservationMs) {
  if (Number.isSafeInteger(row.settledAt)) return row.settledAt <= at ? row.expected : undefined;
  if (row.createdAt + reservationMs <= at) return 0;
}

function compareLocal(row, expected, debits) {
  if (debits.some(debit => debit.wallet !== row.wallet || debit.orderId !== row.orderId)) return 'discrepancies';
  if (expected === undefined) return 'pending';
  if (expected === 0) return debits.length ? 'discrepancies' : 'matched';
  const exact = debits.length === 1 && debits[0].amount === expected &&
    (row.wallet !== 'manual' || debits[0].spent === expected);
  return exact ? 'matched' : 'discrepancies';
}

function compareSponsor(expected, settlement, debits) {
  if (debits.length) return 'discrepancies';
  if (settlement?.status === 'held' || expected === undefined) return 'pending';
  if (!settlement || !Number.isSafeInteger(settlement.credits) || settlement.credits < 0) return 'unverifiable';
  const expectedStatus = expected > 0 ? 'charged' : 'released';
  return settlement.status === expectedStatus && settlement.credits === expected ? 'matched' : 'discrepancies';
}

export function projectCreditAudit(state, at, reservationMs, lookupSettlement) {
  const creditRows = [];
  const debitsByRequest = new Map();
  for (const debit of state.creditDebits || []) {
    if (!Number.isSafeInteger(debit.at) || debit.at > at) continue;
    if (!debitsByRequest.has(debit.requestId)) debitsByRequest.set(debit.requestId, []);
    debitsByRequest.get(debit.requestId).push(debit);
  }
  let creditPartial = false;
  for (const row of state.creditDecisions || []) {
    if (!Number.isSafeInteger(row.createdAt) || row.createdAt < at - RETENTION_MS || row.createdAt > at ||
        !WALLETS.includes(row.wallet)) continue;
    const expected = expectedDebit(row, at, reservationMs);
    const debits = debitsByRequest.get(row.requestId) || [];
    let status = 'unverifiable';
    if (row.sponsor) {
      try { status = compareSponsor(expected, lookupSettlement(row.sponsor, row.requestId), debits); }
      catch { creditPartial = true; }
    } else if (LOCAL_WALLETS.has(row.wallet)) {
      status = compareLocal(row, expected, debits);
    }
    creditRows.push({ wallet: row.wallet, status });
  }
  return { creditRows, creditPartial };
}

const partition = () => ({ accounts: new Set(), statuses: Object.fromEntries(
  STATUSES.map(status => [status, { attempts: 0, accounts: new Set() }])) });

function add(part, status, account) {
  part.accounts.add(account);
  part.statuses[status].attempts++;
  part.statuses[status].accounts.add(account);
}

const canShowStatuses = part => STATUSES.every(status => {
  const { attempts, accounts } = part.statuses[status];
  return attempts === 0 || accounts.size >= MIN_ACCOUNTS;
});

function display(part, showStatuses) {
  const attempts = STATUSES.reduce((sum, status) => sum + part.statuses[status].attempts, 0);
  return { attempts, ...Object.fromEntries(STATUSES.map(status => [status,
    showStatuses ? part.statuses[status].attempts : null])) };
}

export function reportCreditAudit(accounts) {
  const total = partition();
  const wallets = new Map();
  for (const [account, rows] of accounts) {
    for (const { wallet, status } of rows) {
      if (!WALLETS.includes(wallet) || !STATUSES.includes(status)) continue;
      if (!wallets.has(wallet)) wallets.set(wallet, partition());
      add(wallets.get(wallet), status, account);
      add(total, status, account);
    }
  }
  if (total.accounts.size < MIN_ACCOUNTS) return null;
  const showWallets = [...wallets.values()].every(wallet => wallet.accounts.size >= MIN_ACCOUNTS);
  // Suppressed cells must stay unknown even when comparing row totals to the overall totals.
  const showWalletStatuses = [...wallets.values()].every(canShowStatuses);
  return { ...display(total, canShowStatuses(total)), wallets: showWallets ? WALLETS.filter(wallet => wallets.has(wallet))
    .map(wallet => ({ wallet, ...display(wallets.get(wallet), showWalletStatuses) })) : [] };
}
