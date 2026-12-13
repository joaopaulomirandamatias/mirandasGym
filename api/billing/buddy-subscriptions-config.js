import { isEssencialPlanId } from './app-access.js';

const ACCOUNT = /^[\w-]{1,64}$/;
const PLAN = /^[a-z0-9-]{1,36}$/;
export const BUDDY_SUBSCRIPTION_KINDS = ['individual', 'group'];

export function buddySubscriptionRecoveryConfig(env) {
  const apiKey = env.ASAAS_SANDBOX_API_KEY?.trim();
  const webhookToken = env.ASAAS_SANDBOX_WEBHOOK_TOKEN?.trim();
  return apiKey && !/\s|^\$aact_prod_/i.test(apiKey) && /^[^\r\n]{32,4096}$/.test(webhookToken || '')
    ? { apiKey, webhookToken } : null;
}

export function buddySubscriptionConfig(env, origin) {
  if (env.ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX !== '1') return null;
  const credentials = buddySubscriptionRecoveryConfig(env);
  const accounts = (env.ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS || '').split(',').map(value => value.trim()).filter(Boolean);
  const plans = JSON.parse(env.ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS || '[]');
  const site = URL.parse(origin);
  if (!site || site.protocol !== 'https:' || site.username || site.password || !credentials || !accounts.length || accounts.length > 25 ||
      accounts.some(uid => !ACCOUNT.test(uid)) || !Array.isArray(plans) || !plans.length || plans.length > 8) {
    throw new Error('invalid Buddy subscription sandbox configuration');
  }
  const catalog = plans.map(plan => {
    const minCredits = plan?.kind === 'individual' && isEssencialPlanId(plan.id) ? 0 : 1;
    if (typeof plan?.id !== 'string' || !PLAN.test(plan.id) || !BUDDY_SUBSCRIPTION_KINDS.includes(plan.kind) ||
        typeof plan.label !== 'string' || !plan.label.trim() || plan.label.length > 64 || /[\u0000-\u001f\u007f]/.test(plan.label) ||
        !Number.isSafeInteger(plan.credits) || plan.credits < minCredits || plan.credits > 100_000 ||
        !Number.isSafeInteger(plan.amountCents) || plan.amountCents < 500 || plan.amountCents > 1_000_000) {
      throw new Error('invalid Buddy subscription sandbox plan');
    }
    return { id: plan.id, label: plan.label.trim(), kind: plan.kind, credits: plan.credits, amountCents: plan.amountCents };
  });
  if (new Set(catalog.map(plan => plan.id)).size !== catalog.length) throw new Error('duplicate Buddy subscription sandbox plan');
  return { ...credentials, accounts: new Set(accounts), catalog, returnUrl: new URL('/#/buddy/subscriptions', site).href };
}
