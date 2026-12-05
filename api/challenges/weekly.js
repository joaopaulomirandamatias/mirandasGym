import { published, quickReactionFor, visibleThread } from './social.js';
import { isDebutCheckin } from './store.js';

const DAY = 86_400_000;
const DISPLAY_LIMIT = 10;
const epochDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
const asDay = time => new Date(time).toISOString().slice(0, 10);
const shiftDay = (day, days) => asDay(epochDay(day) + days * DAY);

function weekOf(day) {
  const time = epochDay(day);
  if (!Number.isFinite(time) || asDay(time) !== day) return null;
  // Arithmetic on civil dates keeps the week stable across changes to the group's UTC offset.
  return asDay(time - ((new Date(time).getUTCDay() + 6) % 7) * DAY);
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
      weeks.get(week).push({ checkin, day });
    }
    for (const entries of weeks.values()) {
      entries.sort((a, b) => b.day.localeCompare(a.day) ||
        (b.checkin.newsPublishedAt ?? b.checkin.createdAt) - (a.checkin.newsPublishedAt ?? a.checkin.createdAt));
    }
    const milestoneWeek = group.collectiveMilestone && weekOf(dayAt(group.collectiveMilestone.createdAt, group.timeZone));
    const result = { weeks, milestoneWeek };
    index.set(group, result);
    return result;
  };
}

export function weeklyProjection({ group, viewer, window, weeks, milestoneWeek, person }) {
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
  return { weekStart, weekEnd, timeZone: group.timeZone,
    previousWeekStart, nextWeekStart,
    checkins: visible.slice(0, DISPLAY_LIMIT).map(({ checkin, day }) => ({ checkinId: checkin.id, user: person(checkin.userId), day,
      myReaction: quickReactionFor(checkin, viewer),
      ...(isDebutCheckin(group, checkin) ? { debut: true } : {}) })),
    totalCheckins: visible.length, hasCollectiveMilestone: weekStart === milestoneWeek };
}
