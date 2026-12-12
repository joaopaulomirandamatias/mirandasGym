import { FREE_DAILY_EXERCISE_LIMIT } from '../coach/core/workout-access.js';

export const isEssencialPlanId = id => id === 'essencial' || id === 'essential';
const opensFullApp = id => isEssencialPlanId(id) || id === 'plus' || id === 'max';
const ACCOUNT = /^[\w-]{1,64}$/;
const FREE = Object.freeze({
  tier: 'free', exerciseCatalog: 'basic', dailyExerciseLimit: FREE_DAILY_EXERCISE_LIMIT, historyDays: 30, expiresAt: null
});

export function appAccessPilotAccounts(env) {
  if (env.BUDBOOST_APP_ACCESS_PILOT !== '1') return new Set();
  const accounts = (env.BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS || '').split(',').map(account => account.trim());
  if (accounts.some(account => !ACCOUNT.test(account))) {
    throw new Error('Invalid BudBoost app access pilot accounts.');
  }
  return new Set(accounts);
}

/** Project app access from the account's confirmed currentPaidCycle result. */
export function appAccessForCycle(cycle, at = Date.now()) {
  const { order, payment } = cycle ?? {};
  if (!Number.isSafeInteger(at) || order?.deleted || order?.groupId != null || order?.plan?.kind !== 'individual' ||
      !opensFullApp(order.plan.id) || payment?.status !== 'paid' ||
      !Number.isSafeInteger(payment.startsAt) || !Number.isSafeInteger(payment.expiresAt) ||
      at < payment.startsAt || at >= payment.expiresAt) return FREE;
  return { tier: 'essential', exerciseCatalog: 'full', dailyExerciseLimit: null, historyDays: null, expiresAt: payment.expiresAt };
}
