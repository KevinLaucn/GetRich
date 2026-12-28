import {
  dateKeyOffset,
  getDateTimePreferences,
  getLocalDateParts,
  resolveEffectiveTimeZone,
} from './datetime/index.ts';

export function dayKey(date: Date | number): string {
  const tz = resolveEffectiveTimeZone(getDateTimePreferences().timeZone);
  return getLocalDateParts(new Date(date), tz).dateKey;
}

export function dayAt(now: Date | number | string, ago: number): string {
  const base = typeof now === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(now) ? now : dayKey(new Date(now));
  return dateKeyOffset(base, -ago);
}

export function monthAt(now: Date, ago: number, day: number = 1): string {
  return dayKey(new Date(now.getFullYear(), now.getMonth() - ago, day));
}
