// A lookup failure must leave weekly notices available without opening access to a month.
export function allowedProgressDeliveryPeriods(periods, uid, allowMonth) {
  if (!periods.some(({ period }) => period === 'month')) return periods;
  try { if (allowMonth(uid) === true) return periods; }
  catch { /* The monthly view depends on verified plan access. */ }
  return periods.filter(({ period }) => period === 'week');
}
