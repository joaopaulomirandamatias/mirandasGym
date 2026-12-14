const ACCOUNT = /^[\w-]{1,64}$/;
const PACK = /^[a-z0-9-]{1,36}$/;
const SOURCES = new Set(['individual', 'group', 'trainer']);
const INVALID_CONFIG = 'invalid Buddy top-up sandbox configuration';

export function buddyTopupRecoveryConfig(env) {
  const apiKey = env.ASAAS_SANDBOX_API_KEY?.trim();
  const webhookToken = env.ASAAS_SANDBOX_WEBHOOK_TOKEN?.trim();
  return apiKey && !/\s|^\$aact_prod_/i.test(apiKey) && /^[^\r\n]{32,4096}$/.test(webhookToken || '')
    ? { apiKey, webhookToken } : null;
}

export function buddyTopupAccounts(env) {
  const accounts = (env.ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (accounts.length > 25 || accounts.some(uid => !ACCOUNT.test(uid))) return new Set();
  return new Set(accounts);
}

export function buddyTopupCatalog(env, origin) {
  const accounts = buddyTopupAccounts(env);
  const packs = JSON.parse(env.ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS || '[]');
  const site = URL.parse(origin);
  if (!site || site.protocol !== 'https:' || site.username || site.password ||
      !accounts.size ||
      !Array.isArray(packs) || !packs.length || packs.length > 8) {
    throw new Error(INVALID_CONFIG);
  }
  const catalog = packs.map(pack => {
    if (!pack || typeof pack.id !== 'string' || !PACK.test(pack.id) || typeof pack.label !== 'string' ||
        !pack.label.trim() || pack.label.length > 64 || /[\u0000-\u001f\u007f]/.test(pack.label) ||
        !Number.isSafeInteger(pack.credits) || pack.credits < 1 || pack.credits > 100_000 ||
        !Number.isSafeInteger(pack.amountCents) || pack.amountCents < 500 || pack.amountCents > 1_000_000 ||
        (pack.sources !== undefined && (!Array.isArray(pack.sources) || !pack.sources.length ||
          pack.sources.length > SOURCES.size || new Set(pack.sources).size !== pack.sources.length ||
          pack.sources.some(source => !SOURCES.has(source))))) {
      throw new Error('invalid Buddy top-up sandbox pack');
    }
    return { id: pack.id, label: pack.label.trim(), credits: pack.credits, amountCents: pack.amountCents,
      ...(pack.sources === undefined ? {} : { sources: pack.sources }) };
  });
  if (new Set(catalog.map(pack => pack.id)).size !== catalog.length) throw new Error('duplicate Buddy top-up sandbox pack');
  return { accounts, catalog, pixEnabled: env.ASAAS_BUDDY_TOPUPS_SANDBOX_PIX === '1',
    returnUrl: new URL('/#/buddy/credits', site).href };
}

export function buddyTopupConfig(env, origin) {
  if (env.ASAAS_BUDDY_TOPUPS_SANDBOX !== '1') return null;
  const credentials = buddyTopupRecoveryConfig(env);
  if (!credentials) throw new Error(INVALID_CONFIG);
  return { ...credentials, ...buddyTopupCatalog(env, origin) };
}
