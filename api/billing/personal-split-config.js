import { personalSplitRule } from './personal-split-reconciliation.js';

const ACCOUNT = /^[\w-]{1,64}$/;
const OFFER = /^[a-z0-9-]{1,40}$/;
const CUSTOMER = /^cus_[A-Za-z0-9_-]{1,156}$/;

export function personalSplitRecoveryConfig(env) {
  const apiKey = env.ASAAS_SANDBOX_API_KEY?.trim();
  const webhookToken = env.ASAAS_SANDBOX_WEBHOOK_TOKEN?.trim();
  return apiKey && !/\s|^\$aact_prod_/i.test(apiKey) && /^[^\r\n]{32,4096}$/.test(webhookToken || '')
    ? { apiKey, webhookToken } : null;
}

export function personalSplitConfig(env, origin) {
  if (env.ASAAS_PERSONAL_SPLIT_SANDBOX !== '1') return null;
  const credentials = personalSplitRecoveryConfig(env);
  const issuerWalletId = env.ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID?.trim();
  const configured = JSON.parse(env.ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS || '[]');
  const site = URL.parse(origin);
  const invalid = () => new Error('Invalid Personal split Sandbox configuration.');
  if (site?.protocol !== 'https:' || site.username || site.password || !credentials ||
      !Array.isArray(configured) || !configured.length || configured.length > 100) throw invalid();

  const offers = new Map();
  const customerOwners = new Map();
  const trainerWallets = new Map();
  for (const offer of configured) {
    const { id, learnerId, trainerId, customerId, amountCents, label, walletId, fixedCents, percentualValue } = offer || {};
    if (typeof id !== 'string' || !OFFER.test(id) || offers.has(id) ||
        typeof learnerId !== 'string' || typeof trainerId !== 'string' || !ACCOUNT.test(learnerId) || !ACCOUNT.test(trainerId) || learnerId === trainerId ||
        typeof customerId !== 'string' || !CUSTOMER.test(customerId) || (customerOwners.has(customerId) && customerOwners.get(customerId) !== learnerId) ||
        !Number.isSafeInteger(amountCents) || amountCents < 500 || amountCents > 1_000_000 ||
        typeof label !== 'string' || !label.trim() || label.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(label) ||
        (fixedCents != null && fixedCents >= amountCents)) throw invalid();
    const rule = personalSplitRule({ issuerWalletId, walletId, fixedCents, percentualValue });
    if (trainerWallets.has(trainerId) && trainerWallets.get(trainerId) !== rule.walletId) throw invalid();
    customerOwners.set(customerId, learnerId);
    trainerWallets.set(trainerId, rule.walletId);
    offers.set(id, { id, learnerId, trainerId, customerId, amountCents, label: label.trim(),
      issuerWalletId: issuerWalletId.toLowerCase(), walletId: rule.walletId,
      ...(fixedCents != null ? { fixedCents } : { percentualValue: rule.percentualValue }) });
  }
  return { ...credentials, offers, returnUrl: new URL('/#/personal-split', site).href };
}
