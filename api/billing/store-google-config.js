export const PLAY_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*){1,15}$/;
export const PLAY_PRODUCT = /^[a-z0-9][a-z0-9._-]{0,149}$/;
export const PLAY_TOKEN = /^[A-Za-z0-9._~+\/=-]{8,4096}$/;
export const PLAY_ORDER = /^GPA\.[A-Za-z0-9._-]{1,145}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;

export function googlePlayStorePackageName(env) {
  const packageName = env.GOOGLE_PLAY_STORE_PACKAGE?.trim();
  return packageName && packageName.length <= 255 && PLAY_PACKAGE.test(packageName) ? packageName : null;
}

export function googlePlayStoreConfig(env) {
  if (env.GOOGLE_PLAY_STORE_PILOT !== '1') return null;
  const packageName = googlePlayStorePackageName(env);
  const accounts = (env.GOOGLE_PLAY_STORE_ACCOUNTS || '').split(',').map(value => value.trim()).filter(Boolean);
  const configured = JSON.parse(env.GOOGLE_PLAY_STORE_PRODUCTS || '[]');
  if (!packageName || !accounts.length || accounts.length > 50 ||
      accounts.some(value => !ACCOUNT.test(value)) || !Array.isArray(configured) || !configured.length || configured.length > 12) {
    throw new Error('invalid Google Play pilot configuration');
  }
  const products = configured.map(plan => {
    if (typeof plan?.productId !== 'string' || !PLAY_PRODUCT.test(plan.productId) ||
        !Number.isSafeInteger(plan.credits) || plan.credits < 1 || plan.credits > 100_000) throw new Error('invalid Google Play pilot product');
    return { productId: plan.productId, credits: plan.credits };
  });
  if (new Set(products.map(product => product.productId)).size !== products.length) throw new Error('duplicate Google Play pilot product');
  return { packageName, accounts: new Set(accounts), products };
}
