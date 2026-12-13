import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectCreditAudit, pruneCreditAudit, recordLocalDebit, reportCreditAudit, settleCreditRequest, startCreditAudit } from '../coach/buddy/credit-audit.js';
import { RESERVATION_MS } from '../coach/buddy/store.js';

const NOW = 1_797_200_000_000;
const noSettlement = () => null;
const view = (state, at = NOW, lookup = noSettlement) => projectCreditAudit(state, at, RESERVATION_MS, lookup);

function accepted(state, id, wallet, { at = NOW - 10, sponsor, topupId } = {}) {
  const request = { id, createdAt: at, sponsor, topupId };
  startCreditAudit(state, request, wallet, 1);
  return request;
}

test('offsetting or misplaced local debits do not reconcile against the wallet total', () => {
  const state = {};
  const wallet = 'manual';
  const noDebit = accepted(state, 'a', wallet);
  const chargedFailure = accepted(state, 'b', wallet);
  const shortBalance = accepted(state, 'c', wallet);
  const wrongLot = accepted(state, 'd', 'individual-extra', { topupId: 'chosen' });
  const replay = accepted(state, 'e', 'individual-extra', { topupId: 'chosen' });
  const matched = accepted(state, 'f', wallet);
  const cancelled = accepted(state, 'g', wallet);
  for (const request of [noDebit, shortBalance, wrongLot, replay, matched]) settleCreditRequest(state, request, 'done', NOW);
  for (const request of [chargedFailure, cancelled]) settleCreditRequest(state, request, 'cancelled', NOW);
  recordLocalDebit(state, 'b', { wallet, amount: 1, spent: 1 }, NOW);
  recordLocalDebit(state, 'c', { wallet, amount: 0, spent: 1 }, NOW);
  recordLocalDebit(state, 'd', { wallet: 'individual-extra', orderId: 'wrong', amount: 1 }, NOW);
  for (const id of ['e', 'e']) recordLocalDebit(state, id, { wallet: 'individual-extra', orderId: 'chosen', amount: 1 }, NOW);
  recordLocalDebit(state, 'f', { wallet, amount: 1, spent: 1 }, NOW);
  assert.deepEqual(view(state).creditRows.map(row => row.status), [
    'discrepancies', 'discrepancies', 'discrepancies', 'discrepancies', 'discrepancies', 'matched', 'matched',
  ]);
});

test('shared-wallet holds, missing proof and failed reads have distinct outcomes from mismatched debits', () => {
  const state = {};
  const sponsor = { ownerId: 'private-sponsor', startsAt: NOW - 30 * RESERVATION_MS };
  for (const id of ['held', 'missing', 'failedRead', 'releasedInstead', 'overdrawn', 'charged', 'badFailure', 'released']) {
    const request = accepted(state, id, 'trainer', { at: NOW - 2 * RESERVATION_MS, sponsor });
    settleCreditRequest(state, request, ['badFailure', 'released'].includes(id) ? 'timeout' : 'done', NOW - RESERVATION_MS);
  }
  const evidence = {
    held: { status: 'held' }, releasedInstead: { status: 'released', credits: 0 }, overdrawn: { status: 'charged', credits: 2 },
    charged: { status: 'charged', credits: 1 }, badFailure: { status: 'charged', credits: 1 },
    released: { status: 'released', credits: 0 },
  };
  const snapshot = view(state, NOW, (storedSponsor, id) => {
    assert.equal(storedSponsor, sponsor);
    if (id === 'failedRead') throw new Error('Ledger unavailable');
    return evidence[id] ?? null;
  });
  assert.equal(snapshot.creditPartial, true);
  assert.deepEqual(snapshot.creditRows.map(row => row.status), [
    'pending', 'unverifiable', 'unverifiable', 'discrepancies', 'discrepancies', 'matched', 'discrepancies', 'matched',
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-sponsor|releasedInstead|failedRead/);
});

test('credit audit uses the acceptance window and evaluates only movements through the snapshot', () => {
  const state = {};
  const cutoff = NOW - 30 * 86_400_000;
  accepted(state, 'old', 'manual', { at: cutoff - 1 });
  accepted(state, 'expired', 'manual', { at: cutoff });
  const current = accepted(state, 'current', 'manual');
  settleCreditRequest(state, current, 'done', NOW + 1);
  recordLocalDebit(state, 'current', { wallet: 'manual', amount: 1, spent: 1 }, NOW + 1);
  assert.deepEqual(view(state).creditRows.map(row => row.status), ['matched', 'pending']);
  assert.deepEqual(view(state, NOW + 1).creditRows, [{ wallet: 'manual', status: 'matched' }]);
  pruneCreditAudit(state, NOW + 1);
  assert.deepEqual(state.creditDecisions.map(row => row.requestId), ['current']);
});

const row = (wallet, status) => ({ wallet, status });

test('aggregates suppress small bases and status partitions, including when a difference would disclose them', () => {
  const accounts = [
    ['private-a', [row('manual', 'matched'), row('manual', 'pending'), row('individual', 'pending')]],
    ['private-b', [row('manual', 'matched'), row('individual', 'pending')]],
    ['private-c', [row('manual', 'matched'), row('individual', 'pending')]],
  ];
  assert.equal(reportCreditAudit(accounts.slice(0, 2)), null);
  const report = reportCreditAudit(accounts);
  const suppressed = { matched: null, pending: null, discrepancies: null, unverifiable: null };
  assert.deepEqual(report, { attempts: 7, matched: 3, pending: 4, discrepancies: 0, unverifiable: 0,
    wallets: [{ wallet: 'manual', attempts: 4, ...suppressed }, { wallet: 'individual', attempts: 3, ...suppressed }] });
  assert.doesNotMatch(JSON.stringify(report), /private-/);
  accounts[0][1].push(row('trainer', 'discrepancies'));
  assert.deepEqual(reportCreditAudit(accounts), { attempts: 8, ...suppressed, wallets: [] });
});
