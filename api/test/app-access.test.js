import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appAccessForCycle, appAccessPilotAccounts } from '../billing/app-access.js';
import { currentPaidCycle } from '../billing/buddy-subscriptions-cycle.js';

const START = Date.UTC(2026, 11, 1);
const END = Date.UTC(2027, 0, 1);
const NOW = Date.UTC(2026, 11, 12);
const emptyAccess = { tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: 2, historyDays: 30, expiresAt: null };
const fullAccess = { tier: 'essential', exerciseCatalog: 'full', dailyExerciseLimit: null, historyDays: null, expiresAt: END };

test('only a valid explicit allowlist can activate the app access pilot', () => {
  const env = { BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'alpha, beta,alpha' };
  assert.deepEqual(appAccessPilotAccounts(env), new Set());
  assert.deepEqual(appAccessPilotAccounts({ ...env, BUDBOOST_APP_ACCESS_PILOT: '1' }), new Set(['alpha', 'beta']));
  for (const accounts of ['', '*', 'alpha,', 'a b', 'a'.repeat(65)]) {
    assert.throws(() => appAccessPilotAccounts({ BUDBOOST_APP_ACCESS_PILOT: '1', BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: accounts }),
      { message: 'Invalid BudBoost app access pilot accounts.' });
  }
});

function order(id = 'essencial', kind = 'individual') {
  return { plan: { id, kind }, payments: [{ status: 'paid', startsAt: START, expiresAt: END }] };
}

test('known paid individual plans open the full app even when there are no Buddy credits left', () => {
  for (const id of ['essencial', 'essential', 'plus', 'max']) {
    const subscription = order(id);
    subscription.plan.credits = 0;
    const paid = currentPaidCycle([subscription], NOW);
    assert.deepEqual(appAccessForCycle(paid, NOW), fullAccess);
  }
});

test('unknown products and group or trainer plans grant no individual upgrade', () => {
  const inGroup = { ...order(), groupId: 'group-a' };
  for (const subscription of [order('individual-test'), order('__proto__'), order('essential', 'group'), order('plus', 'trainer'), inGroup]) {
    assert.deepEqual(appAccessForCycle(currentPaidCycle([subscription], NOW), NOW), emptyAccess);
  }
});

test('the upgrade lasts through the confirmed interval after cancellation of renewal', () => {
  const subscription = { ...order(), cancelledAt: NOW };
  const cycle = currentPaidCycle([subscription], NOW);
  assert.deepEqual(appAccessForCycle(cycle, START), fullAccess);
  assert.deepEqual(appAccessForCycle(cycle, END - 1), fullAccess);
  assert.deepEqual(appAccessForCycle(cycle, END), emptyAccess);
  assert.deepEqual(appAccessForCycle(cycle, START - 1), emptyAccess);
});

test('pending, reversed, missing and invalid cycles remain Free', () => {
  const subscription = order();
  for (const status of ['pending', 'suspended', 'refunded']) {
    const payment = { ...subscription.payments[0], status };
    assert.deepEqual(appAccessForCycle({ order: subscription, payment }, NOW), emptyAccess);
  }
  const cycle = currentPaidCycle([subscription], NOW);
  for (const snapshot of [null, {}, { ...cycle, order: { ...cycle.order, deleted: true } },
    { ...cycle, payment: { ...cycle.payment, startsAt: String(START) } }]) {
    assert.deepEqual(appAccessForCycle(snapshot, NOW), emptyAccess);
  }
  assert.deepEqual(appAccessForCycle(cycle, NaN), emptyAccess);
});

test('a later confirmed renewal immediately supplies the new expiration', () => {
  const renewedUntil = Date.UTC(2027, 1, 1);
  const subscription = order();
  subscription.payments.push({ status: 'paid', startsAt: END, expiresAt: renewedUntil });
  const cycle = currentPaidCycle([subscription], END);
  assert.deepEqual(appAccessForCycle(cycle, END), { ...fullAccess, expiresAt: renewedUntil });
});
