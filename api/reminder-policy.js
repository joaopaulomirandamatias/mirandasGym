// The same wall-clock rule applies when scheduling and when deciding whether to send.
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const MAX_EPOCH = 8_640_000_000_000_000;
const TIME_ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const BROWSER_DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const mod = (value, divisor) => ((value % divisor) + divisor) % divisor;
const validEpoch = value => Number.isSafeInteger(value) && Math.abs(value) <= MAX_EPOCH;

export const browserDeviceId = value => typeof value === 'string' && BROWSER_DEVICE_ID.test(value) ? value : undefined;
export const preferredReminderBrowser = state => browserDeviceId(state?.reminderPolicy?.preferredBrowserId);

export const REMINDER_DAY_FIELDS = Object.freeze({ workout: 'workoutDays', nudge: 'nudgeDays', checkin: 'checkinDays' });

export function reminderDaysValue(value) {
  if (!Array.isArray(value) || !value.length || value.length > 7 || new Set(value).size !== value.length) return null;
  for (const day of value) if (!Number.isInteger(day) || day < 0 || day > 6) return null;
  return value;
}

export function reminderDaysOf(state, kind) {
  if (!Object.hasOwn(REMINDER_DAY_FIELDS, kind)) return null;
  return reminderDaysValue(state?.reminderPolicy?.[REMINDER_DAY_FIELDS[kind]]);
}

export function reminderOccursOn(state, kind, weekday) {
  const days = reminderDaysOf(state, kind);
  return !days || days.includes(weekday);
}

function parseClock(value) {
  if (typeof value !== 'string' || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) return null;
  const [hours, minutes] = value.split(':').map(Number);
  return (hours * 60 + minutes) * MINUTE;
}

const formatters = new Map();

function formatterFor(timeZone) {
  // Some engines accept numeric UTC offsets as Intl time zones. The policy uses IANA names.
  if (typeof timeZone !== 'string' || timeZone.length > 128 || !TIME_ZONE_NAME.test(timeZone)) return null;
  if (formatters.has(timeZone)) return formatters.get(timeZone);
  let format = null;
  try {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch { /* Use the caller's time zone if the saved name is unavailable. */ }
  if (formatters.size >= 64) formatters.delete(formatters.keys().next().value);
  formatters.set(timeZone, format);
  return format;
}

function quietSchedule(state, fallbackTimeZone) {
  const quiet = state?.reminderPolicy?.quiet;
  if (quiet?.on !== true) return null;
  const from = parseClock(quiet.from);
  const to = parseClock(quiet.to);
  if (from === null || to === null || from === to) return null;
  const format = formatterFor(quiet.timeZone) || formatterFor(fallbackTimeZone);
  return format ? { from, to, format } : null;
}

function clockAt(format, whenMs) {
  const parts = format.formatToParts(whenMs);
  const hours = Number(parts.find(part => part.type === 'hour').value) % 24;
  const minutes = Number(parts.find(part => part.type === 'minute').value);
  const seconds = Number(parts.find(part => part.type === 'second').value);
  return (hours * 60 + minutes) * MINUTE + seconds * SECOND + mod(whenMs, SECOND);
}

function quietAt({ from, to }, clock) {
  return from < to ? clock >= from && clock < to : clock >= from || clock < to;
}

export function reminderAllowedAt(state, whenMs, fallbackTimeZone) {
  if (!validEpoch(whenMs)) return true;
  const pauseUntil = state?.reminderPolicy?.pauseUntil;
  if (validEpoch(pauseUntil) && whenMs < pauseUntil) return false;
  const quiet = quietSchedule(state, fallbackTimeZone);
  return !quiet || !quietAt(quiet, clockAt(quiet.format, whenMs));
}

// Seconds rounded down for Web Push TTL. Return 0 during quiet hours, and null if the
// window does not reach quiet hours. The pause only affects reminderAllowedAt.
export function reminderQuietStartsWithin(state, nowMs, windowSeconds, fallbackTimeZone) {
  if (!validEpoch(nowMs) || !Number.isFinite(windowSeconds) || windowSeconds < 0) return null;
  const quiet = quietSchedule(state, fallbackTimeZone);
  if (!quiet) return null;
  const end = Math.min(MAX_EPOCH, nowMs + Math.floor(windowSeconds * SECOND));
  let cursor = nowMs;
  let clock = clockAt(quiet.format, cursor);
  while (!quietAt(quiet, clock)) {
    const nextStart = cursor + mod(quiet.from - clock, DAY);
    const probe = Math.min(nextStart, end);
    const followsClock = when => clockAt(quiet.format, when) === mod(clock + when - cursor, DAY);
    if (followsClock(probe)) return nextStart <= end ? Math.floor((nextStart - nowMs) / SECOND) : null;

    // A time-zone transition changes the first start. Find the jump, including a skipped
    // start or a repeated hour, then apply the rule to the clock on the other side.
    let before = cursor;
    let after = probe;
    while (after - before > 1) {
      const middle = before + Math.floor((after - before) / 2);
      if (followsClock(middle)) before = middle;
      else after = middle;
    }
    cursor = after;
    clock = clockAt(quiet.format, cursor);
  }
  return Math.floor((cursor - nowMs) / SECOND);
}
