import { ChallengeError } from './limits.js';
import { published, quickReactionFor, visibleThread } from './social.js';
import { isDebutCheckin } from './store.js';

const DAY = 86_400_000;
const DISPLAY_LIMIT = 10;
const CURSOR_LIMIT = 160;
const validTimestamp = value => Number.isSafeInteger(value) && value >= 0 && value < 8.64e15;
const epochDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
const asDay = time => new Date(time).toISOString().slice(0, 10);
const shiftDay = (day, days) => asDay(epochDay(day) + days * DAY);
const invalidCursor = () => new ChallengeError(400, 'challenge-weekly-cursor', 'Esta página do resumo não está disponível. Volte às mais recentes.');

function weekOf(day) {
  const time = epochDay(day);
  if (!Number.isFinite(time) || asDay(time) !== day) return null;
  // Arithmetic on civil dates keeps the week stable across changes to the group's UTC offset.
  return asDay(time - ((new Date(time).getUTCDay() + 6) % 7) * DAY);
}

export function readWeeklyCursor(values, challengeId, weekStart) {
  if (!values.length) return null;
  const [value] = values;
  if (values.length !== 1 || value.length > CURSOR_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidCursor();
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.toString('base64url') !== value) throw invalidCursor();
  let data;
  try { data = JSON.parse(buffer.toString('utf8')); } catch { throw invalidCursor(); }
  if (!Array.isArray(data) || data.length !== 7) throw invalidCursor();
  const [version, challenge, week, direction, day, at, id] = data;
  if (version !== 1 || challenge !== challengeId || week !== weekStart ||
    !['previous', 'next'].includes(direction) || weekOf(day) !== weekStart ||
    !validTimestamp(at) || typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) throw invalidCursor();
  return { direction, day, at, id };
}

function weeklyCursor(challengeId, weekStart, direction, { day, at, id }) {
  return Buffer.from(JSON.stringify([1, challengeId, weekStart, direction, day, at, id])).toString('base64url');
}

function byPublication(a, b) {
  const difference = b.day.localeCompare(a.day) || b.at - a.at;
  if (difference || a.id === b.id) return difference;
  return a.id > b.id ? -1 : 1;
}

function pageBounds(entries, cursor) {
  if (!cursor) return { start: 0, end: DISPLAY_LIMIT };
  const previous = cursor.direction === 'previous';
  // Compare with the boundary key even when its publication is no longer visible or was deleted.
  const index = entries.findIndex(entry => {
    const order = byPublication(entry, cursor);
    return previous ? order >= 0 : order > 0;
  });
  const boundary = index === -1 ? entries.length : index;
  return previous ? { start: Math.max(0, boundary - DISPLAY_LIMIT), end: boundary }
    : { start: boundary, end: boundary + DISPLAY_LIMIT };
}

export function weeklyWindow(group, today, requested) {
  const currentWeek = weekOf(today);
  const firstWeek = weekOf(group.startDate < today ? group.startDate : today);
  const weekStart = requested ?? currentWeek;
  if (weekOf(weekStart) !== weekStart || weekStart < firstWeek || weekStart > currentWeek) return null;
  return { weekStart, weekEnd: shiftDay(weekStart, 6), currentWeek, firstWeek,
    lastScheduledWeek: weekOf(group.endDate < today ? group.endDate : today) };
}

export function createWeeklySources(dayAt) {
  const index = new WeakMap();
  return group => {
    if (index.has(group)) return index.get(group);
    const weeks = new Map();
    for (const checkin of group.checkins) {
      if (!published(checkin)) continue;
      const day = checkin.newsPublishedAt === undefined ? checkin.day : dayAt(checkin.newsPublishedAt, group.timeZone);
      const week = weekOf(day);
      if (!week) continue;
      if (!weeks.has(week)) weeks.set(week, []);
      const at = checkin.newsPublishedAt ?? checkin.createdAt;
      weeks.get(week).push({ checkin, day, at: validTimestamp(at) ? at : 0, id: checkin.id });
    }
    for (const entries of weeks.values()) entries.sort(byPublication);
    const milestoneWeek = group.collectiveMilestone && weekOf(dayAt(group.collectiveMilestone.createdAt, group.timeZone));
    const result = { weeks, milestoneWeek };
    index.set(group, result);
    return result;
  };
}

export function weeklyProjection({ group, viewer, window, weeks, milestoneWeek, person, cursor }) {
  const { weekStart, weekEnd, firstWeek, lastScheduledWeek, currentWeek } = window;
  const previous = shiftDay(weekStart, -7);
  const next = shiftDay(weekStart, 7);
  let previousWeekStart = previous < firstWeek ? null : previous < lastScheduledWeek ? previous : lastScheduledWeek;
  let nextWeekStart = next <= lastScheduledWeek ? next : null;
  function includeVisibleWeek(week) {
    if (week < firstWeek || week > currentWeek) return;
    if (week < weekStart && (!previousWeekStart || week > previousWeekStart)) previousWeekStart = week;
    if (week > weekStart && (!nextWeekStart || week < nextWeekStart)) nextWeekStart = week;
  }
  if (milestoneWeek) includeVisibleWeek(milestoneWeek);
  for (const [week, entries] of weeks) {
    if (week <= lastScheduledWeek || week === weekStart) continue;
    if (entries.some(({ checkin }) => visibleThread(checkin, viewer))) includeVisibleWeek(week);
  }
  const visible = (weeks.get(weekStart) ?? []).filter(({ checkin }) => visibleThread(checkin, viewer));
  const { start, end } = pageBounds(visible, cursor);
  const page = visible.slice(start, end);
  return { weekStart, weekEnd, timeZone: group.timeZone,
    previousWeekStart, nextWeekStart,
    previousCursor: page.length && start > 0 ? weeklyCursor(group.id, weekStart, 'previous', page[0]) : null,
    nextCursor: page.length && end < visible.length ? weeklyCursor(group.id, weekStart, 'next', page.at(-1)) : null,
    checkins: page.map(({ checkin, day }) => ({ checkinId: checkin.id, user: person(checkin.userId), day,
      myReaction: quickReactionFor(checkin, viewer),
      ...(isDebutCheckin(group, checkin) ? { debut: true } : {}) })),
    totalCheckins: visible.length, hasCollectiveMilestone: weekStart === milestoneWeek };
}
