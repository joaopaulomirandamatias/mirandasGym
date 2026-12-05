import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';

const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
const offset = new Intl.DateTimeFormat('en', { timeZone: 'America/Sao_Paulo', timeZoneName: 'longOffset' });
const dateKey = /^20\d\d-\d\d-\d\d$/;
const cycleDate = ms => new Date(ms).toISOString().slice(0, 10);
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
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const next = cycleDate(Date.UTC(year, month, Math.min(anchorDay ?? day, lastDay)));
  return { startsAt: midnight(dueDate), expiresAt: midnight(next) };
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
