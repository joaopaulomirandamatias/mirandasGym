export const WEEK_TARGET_MAX = 7;

/** The rotation's weekly workout target, or null when no valid target is set. */
export function weekTargetOf(profile) {
  const value = profile?.weekTarget;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const target = Math.round(Number(value));
  return target >= 1 && target <= WEEK_TARGET_MAX ? target : null;
}
