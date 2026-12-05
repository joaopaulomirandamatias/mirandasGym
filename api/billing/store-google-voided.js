const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RETENTION = 30 * DAY;
const RETENTION_MARGIN = 5 * MINUTE;
const WINDOW = 7 * DAY;
const OVERLAP = HOUR;
const SETTLE_DELAY = 2 * MINUTE;
const POLL_INTERVAL = 15 * MINUTE;
const MAX_PAGES = 4;

/** Recover voids through the Play Console's reporting API. The checkpoint uses the
 * requested window end, since Google filters by when a void is reported internally. */
export function createGoogleVoidedRecovery({ provider, journal, revokeKnown, now }) {
  if (typeof provider.listVoidedPurchases !== 'function') return null;
  let scan;
  let retryAt = 0;
  let retryStatus;

  async function run() {
    if (!journal.hasAttributedPurchase()) {
      scan = null;
      return { status: 'idle' };
    }
    const time = now();
    const saved = journal.voidedProgress();
    const report = { status: 'idle', pages: 0, matched: 0, skipped: 0, ...saved };
    if (time < retryAt) return { ...report, status: retryStatus };

    const floor = time - RETENTION + RETENTION_MARGIN;
    const target = time - SETTLE_DELAY;
    if (scan && scan.startMs < time - RETENTION) scan = null;
    if (!scan) {
      const startFrom = Math.max(floor, saved.through ?? floor);
      if (target - startFrom < POLL_INTERVAL) return report;
      scan = { startMs: Math.max(floor, startFrom - OVERLAP), endMs: Math.min(target, startFrom + WINDOW),
        pageToken: null, seen: new Set(), gapUntil: (saved.through !== null && saved.through < floor) ? floor : saved.gapUntil };
    }

    for (let page = 0; page < MAX_PAGES; page++) {
      try {
        const { startMs, endMs, pageToken } = scan;
        const result = await provider.listVoidedPurchases({ startMs, endMs, pageToken });
        const { purchases, nextPageToken } = result;
        if (!Array.isArray(purchases) || (nextPageToken && scan.seen.has(nextPageToken))) {
          throw new Error('Google Play voided purchases page unavailable');
        }
        report.pages++;
        for (const purchase of purchases) {
          if (await revokeKnown(purchase)) report.matched++;
          else report.skipped++;
        }
        if (!nextPageToken) {
          const checkpoint = { through: endMs, gapUntil: scan.gapUntil };
          journal.saveVoidedProgress(checkpoint);
          scan = null;
          return { ...report, ...checkpoint, status: 'completed' };
        }
        // Continuation tokens stay in memory. Restarting a partial window replays its known
        // grants idempotently, and no cursor is saved until every page has been applied.
        scan.seen.add(nextPageToken);
        scan.pageToken = nextPageToken;
      } catch (error) {
        const permission = error?.status === 401 || error?.status === 403;
        if (permission || (scan.pageToken && [400, 410].includes(error?.status))) scan = null;
        retryAt = time + (permission ? HOUR : MINUTE);
        retryStatus = permission ? 'permission-unavailable' : 'retry';
        return { ...report, status: retryStatus };
      }
    }
    return { ...report, status: 'continuing' };
  }

  return { run };
}
