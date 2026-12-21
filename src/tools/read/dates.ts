import { z } from 'zod';

export const timezone = z.string().max(80).refine(zone => {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}, 'Use an IANA timezone such as Europe/Berlin.');

export function localDay(zone: string) {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (time: number) => format.format(time);
}

// Shift a calendar date, not the instant: local days can span 23 or 25 hours.
export function shiftDay(day: string, days: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
