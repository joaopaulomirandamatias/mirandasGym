const ACCOUNT = /^[\w-]{1,64}$/;
const PLAN = /^[a-z0-9-]{1,36}$/;
const INVALID_CONFIG = 'invalid personal billing sandbox configuration';

export function personalBillingRecoveryConfig(env) {
  const apiKey = env.ASAAS_SANDBOX_API_KEY?.trim();
  const webhookToken = env.ASAAS_SANDBOX_WEBHOOK_TOKEN?.trim();
  return apiKey && !/\s|^\$aact_prod_/i.test(apiKey) && /^[^\r\n]{32,4096}$/.test(webhookToken || '')
    ? { apiKey, webhookToken } : null;
}

export function personalBillingAccounts(env) {
  const accounts = env.ASAAS_PERSONAL_SANDBOX_ACCOUNTS?.split(',').map(value => value.trim()).filter(Boolean) || [];
  return accounts.length <= 25 && accounts.every(uid => ACCOUNT.test(uid)) ? new Set(accounts) : new Set();
}

export function personalBillingCatalog(env, origin) {
  const accounts = personalBillingAccounts(env);
  const plans = JSON.parse(env.ASAAS_PERSONAL_SANDBOX_PLANS || '[]');
  const site = new URL(origin);
  if (site.protocol !== 'https:' ||
      site.username || site.password ||
      accounts.size === 0 ||
      !Array.isArray(plans) || plans.length === 0 || plans.length > 8) {
    throw new Error(INVALID_CONFIG);
  }
  const catalog = plans.map(plan => {
    if (!plan || typeof plan.id !== 'string' || !PLAN.test(plan.id) || typeof plan.label !== 'string' ||
        !plan.label.trim() || plan.label.length > 64 || !Number.isSafeInteger(plan.seats) || plan.seats < 1 || plan.seats > 1000 ||
        !Number.isSafeInteger(plan.amountCents) || plan.amountCents < 500 || plan.amountCents > 1_000_000 ||
        (plan.buddyCredits !== undefined && (!Number.isSafeInteger(plan.buddyCredits) || plan.buddyCredits < 1 || plan.buddyCredits > 100_000))) {
      throw new Error('invalid personal billing plan');
    }
    const { id, label, seats, amountCents, buddyCredits } = plan;
    return { id, label: label.trim(), seats, amountCents, ...(buddyCredits === undefined ? {} : { buddyCredits }) };
  });
  if (new Set(catalog.map(plan => plan.id)).size !== catalog.length) throw new Error('duplicate sandbox billing plan');
  return { accounts, catalog, returnUrl: new URL('/#/trainer/billing', site).href };
}

export function personalBillingConfig(env, origin) {
  if (env.ASAAS_PERSONAL_SANDBOX !== '1') return null;
  const credentials = personalBillingRecoveryConfig(env);
  if (!credentials) throw new Error(INVALID_CONFIG);
  return { ...credentials, ...personalBillingCatalog(env, origin) };
}
