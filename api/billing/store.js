import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';

const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
const offset = new Intl.DateTimeFormat('en', { timeZone: 'America/Sao_Paulo', timeZoneName: 'longOffset' });
const dateKey = /^20\d\d-\d\d-\d\d$/;
const cycleDate = ms => new Date(ms).toISOString().slice(0, 10);
const lastDayOfMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
export const billingDay = ms => calendar.format(ms);

function midnight(key) {
  const noon = Date.parse(key + 'T12:00:00Z');
  const zone = offset.formatToParts(noon).find(part => part.type === 'timeZoneName').value.slice(3);
  return Date.parse(key + 'T00:00:00' + (zone || 'Z'));
}

export function billingCycle(dueDate, anchorDay) {
  if (typeof dueDate !== 'string' || !dateKey.test(dueDate)) return null;
  const due = Date.parse(dueDate + 'T12:00:00Z');
  if (!Number.isFinite(due) || cycleDate(due) !== dueDate) return null;
  const [year, month, day] = dueDate.split('-').map(Number);
  const lastDay = lastDayOfMonth(year, month + 1);
  const next = cycleDate(Date.UTC(year, month, Math.min(anchorDay ?? day, lastDay)));
  return { startsAt: midnight(dueDate), expiresAt: midnight(next) };
}

function recordedAnchorDay(previous, firstDay) {
  if (previous?.anchorDay) return previous.anchorDay;
  if (!previous?.paid) return firstDay;
  // Older Personal records can prove a moved cycle without an explicit anchor.
  const due = billingDay(previous.startsAt);
  const [year, month, day] = due.split('-').map(Number);
  const recorded = billingCycle(due);
  return day !== Math.min(firstDay, lastDayOfMonth(year, month)) &&
    recorded?.startsAt === previous.startsAt && recorded.expiresAt === previous.expiresAt ? day : firstDay;
}

export function billingPaymentCycle(order, payment, { nextDueDate, allowFirstShift = false } = {}) {
  const due = payment.originalDueDate || payment.dueDate;
  const period = billingCycle(due);
  if (!period || period.startsAt < billingCycle(order.day).startsAt) return null;
  let previous;
  for (const recorded of order.payments) {
    if ((recorded.anchorDay || (allowFirstShift && recorded.paid)) && recorded.startsAt < period.startsAt &&
        (!previous || recorded.startsAt > previous.startsAt)) previous = recorded;
  }
  const [year, month, day] = due.split('-').map(Number);
  const anchorDay = recordedAnchorDay(previous, Number(order.day.slice(-2)));
  const linkedRenewal = !!order.subscriptionId && payment.subscriptionId === order.subscriptionId;
  if (day === Math.min(anchorDay, lastDayOfMonth(year, month))) {
    const anchored = { ...billingCycle(due, anchorDay), anchorDay };
    if (!linkedRenewal || day === anchorDay) return anchored;
    // The verified next due date can distinguish schedules that agree in a short month.
    const nextDay = Number(nextDueDate?.slice(-2));
    if (nextDay >= day && nextDay < anchorDay) {
      const adjusted = billingCycle(due, nextDay);
      if (nextDueDate === billingDay(adjusted.expiresAt)) return { ...adjusted, anchorDay: nextDay };
    }
    return { ...anchored, ambiguousAnchor: true };
  }
  if (linkedRenewal) return { ...period, anchorDay: day, changedAnchor: true };
  return allowFirstShift ? { ...period, anchorDay: day } : null;
}

export function createBillingStore(file) {
  let state;

  const read = () => {
    if (state) return state;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.v !== 1 || !Array.isArray(saved.orders) || !Array.isArray(saved.events)) throw new Error('invalid billing store');
      return (state = saved);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return (state = { v: 1, orders: [], events: [] });
    }
  };

  // The persistent volume belongs to one API writer. A failed save leaves the previous state active.
  const write = change => {
    const next = structuredClone(read());
    const result = change(next);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(next), 0o600);
    state = next;
    return result;
  };

  return { read, write };
}

export function seatCycle(orders, userId, at) {
  let current = null;
  for (const order of orders) {
    if (order.userId !== userId) continue;
    for (const payment of order.payments) {
      if (payment.paid && payment.startsAt <= at && payment.expiresAt > at &&
          (!current || payment.startsAt > current.startsAt)) {
        const { buddyCredits } = order.plan;
        current = { limit: order.plan.seats, startsAt: payment.startsAt, expiresAt: payment.expiresAt,
          ...(buddyCredits ? { buddyCredits } : {}) };
      }
    }
  }
  return current || { limit: 0, startsAt: 0, expiresAt: 0 };
}
