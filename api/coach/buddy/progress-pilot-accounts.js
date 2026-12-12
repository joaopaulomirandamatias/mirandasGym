const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function progressPilotAccounts(value) {
  if (value === undefined) return null;
  const accounts = value.split(',').map(id => id.trim());
  if (accounts.some(id => !ACCOUNT_ID.test(id))) {
    throw new TypeError('Invalid Buddy progress pilot accounts');
  }
  return new Set(accounts);
}
