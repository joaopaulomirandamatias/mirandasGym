import { progressPilotAccounts } from './progress-pilot-accounts.js';

export function progressEmailAudience(env) {
  const list = env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS;
  if (list === undefined) {
    return env.BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS === '1'
      ? { mode: 'all', configured: true }
      : { mode: 'missing', configured: false };
  }
  try {
    return { mode: 'restricted', configured: true, accounts: progressPilotAccounts(list) };
  } catch {
    return { mode: 'invalid', configured: false };
  }
}
