import { randomBytes } from 'node:crypto';

const DELAY_MS = 20_000;
const LIFETIME_MS = 5 * 60_000;
const MAX_JOBS = 256;
const validKey = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const snapshot = ({ id, state, scheduledAt }) => ({ id, state, scheduledAt });

/** Process-local diagnostic, separate from the timers that actually remind people to train. */
export function createPushLockTests({ now = Date.now, schedule = setTimeout, cancel = clearTimeout, maxJobs = MAX_JOBS } = {}) {
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 1 || maxJobs > MAX_JOBS) throw new RangeError('Invalid push test capacity');
  const jobs = new Map();
  let delivering = 0;

  function timer(callback, delay) {
    const handle = schedule(callback, delay);
    handle?.unref?.();
    return handle;
  }

  function clearDispatch(job) {
    if (job.dispatchTimer != null) cancel(job.dispatchTimer);
    job.dispatchTimer = null;
  }

  function forget(job) {
    if (jobs.get(job.id) !== job) return;
    jobs.delete(job.id);
    clearDispatch(job);
    if (job.expiryTimer != null) cancel(job.expiryTimer);
    job.expiryTimer = null;
  }

  function prune(at) {
    for (const job of jobs.values()) if (job.expiresAt <= at) forget(job);
  }

  function stopScheduled(job) {
    // Once dispatch starts, only its result can establish whether the service accepted it.
    if (job.state !== 'scheduled') return;
    job.state = 'cancelled';
    clearDispatch(job);
  }

  async function dispatch(job, validate, deliver) {
    job.dispatchTimer = null;
    if (jobs.get(job.id) !== job || job.state !== 'scheduled') return;
    if (now() >= job.expiresAt) { forget(job); return; }
    let allowed = false;
    try { allowed = validate() === true; } catch { /* Missing or revoked destinations cancel the test. */ }
    if (!allowed) { stopScheduled(job); return; }
    if (jobs.get(job.id) !== job || job.state !== 'scheduled') return;
    if (delivering >= maxJobs) { job.state = 'not-accepted'; return; }

    job.state = 'sending';
    delivering++;
    let accepted = false;
    try { accepted = await deliver() === true; } catch { /* A failed dispatch has no confirmed acceptance. */ }
    finally { delivering--; }
    if (jobs.get(job.id) === job) job.state = accepted ? 'accepted' : 'not-accepted';
  }

  function start({ uid, sessionKey, deviceId, validate, deliver } = {}) {
    if (![uid, sessionKey, deviceId].every(validKey) || typeof validate !== 'function' || typeof deliver !== 'function') return null;
    const at = now();
    prune(at);
    for (const job of jobs.values()) {
      if (job.uid === uid && job.deviceId === deviceId && (job.state === 'scheduled' || job.state === 'sending')) {
        return job.sessionKey === sessionKey ? snapshot(job) : null;
      }
    }
    if (jobs.size >= maxJobs || delivering >= maxJobs) return null;
    const id = randomBytes(18).toString('base64url');
    const job = { uid, sessionKey, deviceId, id, state: 'scheduled', scheduledAt: at + DELAY_MS, expiresAt: at + LIFETIME_MS };
    jobs.set(id, job);
    try {
      job.dispatchTimer = timer(() => { void dispatch(job, validate, deliver); }, DELAY_MS);
      job.expiryTimer = timer(() => forget(job), LIFETIME_MS);
    } catch { forget(job); return null; }
    return snapshot(job);
  }

  function ownJob({ uid, sessionKey, id } = {}) {
    const job = jobs.get(id);
    if (!job || job.uid !== uid || job.sessionKey !== sessionKey) return null;
    if (now() < job.expiresAt) return job;
    forget(job);
    return null;
  }

  function read(query) {
    const job = ownJob(query);
    return job ? snapshot(job) : null;
  }

  function readLatest({ uid, sessionKey, deviceId }) {
    const at = now();
    let latest = null;
    for (const job of jobs.values()) {
      if (job.uid === uid && job.sessionKey === sessionKey && job.deviceId === deviceId && job.expiresAt > at) {
        latest = job;
      }
    }
    return latest ? snapshot(latest) : null;
  }

  function stop(query) {
    const job = ownJob(query);
    if (!job) return null;
    stopScheduled(job);
    return snapshot(job);
  }

  function stopSession(uid, sessionKey) {
    prune(now());
    for (const job of jobs.values()) if (job.uid === uid && job.sessionKey === sessionKey) stopScheduled(job);
  }

  function stopUser(uid) {
    prune(now());
    for (const job of jobs.values()) if (job.uid === uid) stopScheduled(job);
  }

  return { start, read, readLatest, stop, stopSession, stopUser };
}
