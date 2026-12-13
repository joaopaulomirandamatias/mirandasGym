import { queueOf } from '../../queue.js';
import { validProgressDay } from './progress-periods.js';

/** The calendar goal follows the active schedule, including legacy profiles with a saved queue. */
export function weekGoalMode(profile, today) {
  const routines = Array.isArray(profile.routines)
    ? profile.routines.filter(routine => routine && typeof routine === 'object' && !Array.isArray(routine)) : [];
  let queue;
  try { queue = queueOf({ ...profile, routines }); } catch { return null; }
  if (queue && !validProgressDay(queue.startsOn)) return null;
  if (!queue) return profile.scheduleMode === 'rotation' ? 'rotation' : 'week';

  const rotationId = profile.rotation?.id;
  if (typeof rotationId === 'string' && rotationId && profile.queue.rotationId === rotationId) return 'rotation';

  // A coach's floating pass can span weeks. Before it starts, the fixed calendar still applies.
  return queue.startsOn <= today ? null : 'week';
}
