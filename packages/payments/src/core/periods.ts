import type { Schedule } from './subscriptions.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const zone = { timeZone: 'Asia/Jerusalem' };
const calendar = new Intl.DateTimeFormat('sv-SE', zone);
const local = new Intl.DateTimeFormat('sv-SE', { ...zone, dateStyle: 'short', timeStyle: 'medium' });

export const israelDate = (ms: number) => calendar.format(ms);

export function instant(date: string | null): number | null {
  if (!date || !/(Z|[+-]\d\d:\d\d)$/.test(date)) return null;
  const ms = Date.parse(date);
  return Number.isFinite(ms) ? ms : null;
}

/** Use the offset at the requested wall time. Midnight and the morning runs are never skipped. */
export function israelTime(date: string, minutes = 0): number {
  const wall = Date.parse(date) + minutes * 60_000;
  const probe = wall - 3 * HOUR;
  const offset = Date.parse(local.format(probe).replace(' ', 'T') + 'Z') - probe;
  return wall - offset;
}

export function nextMorning(nowMs: number, minutes: number): number {
  const today = israelTime(israelDate(nowMs), minutes);
  return today > nowMs ? today : israelTime(israelDate(today + DAY), minutes);
}

function shiftMonth(date: string, months: number, anchor: number) {
  const [year, month] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + months, anchor)).toISOString().slice(0, 10);
}

export function scheduleFor(paidAtMs: number): Schedule {
  const date = israelDate(paidAtMs);
  const day = Number(date.slice(-2));
  const anchorDay = day <= 28 ? day : 1;
  return { anchorDay, period1Start: shiftMonth(date, day === anchorDay ? 1 : 2, anchorDay) };
}

export function periodEnd({ period1Start, anchorDay }: Schedule, index: number): number {
  return israelTime(shiftMonth(period1Start, index, anchorDay));
}

export function periodAt(schedule: Schedule, atMs: number): number {
  const [year, month, day] = israelDate(atMs).split('-').map(Number);
  const [firstYear, firstMonth] = schedule.period1Start.split('-').map(Number);
  return Math.max(0, (year - firstYear) * 12 + month - firstMonth + (day >= schedule.anchorDay ? 1 : 0));
}
