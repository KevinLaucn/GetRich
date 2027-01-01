import { dateKeyOffset, getLocalDateParts } from './datetime/core.ts';

const dayMs = 86_400_000;
export const maxScheduleDelay = 365 * dayMs;

export function canScheduleAt(at: number | undefined, now = Date.now()): at is number {
  return typeof at === 'number' && Number.isSafeInteger(at) && at > now && at <= now + maxScheduleDelay;
}

/** Convert a calendar selection in the account's time zone, not the host OS zone.
 * Check both sides of an offset change. A skipped minute must never silently
 * roll forward. In a fold retain the original occurrence when rescheduling. */
export function scheduleInstant(
  day: string,
  clock: string,
  timeZone: string,
  initialAt?: number,
  now = Date.now(),
): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) return null;
  const wall = Date.parse(`${day}T${clock}:00Z`);
  if (!Number.isFinite(wall)) return null;
  const [hour, minute] = clock.split(':').map(Number);
  const matches = (ms: number) => {
    const parts = getLocalDateParts(new Date(ms), timeZone);
    return parts.dateKey === day && parts.hour === hour && parts.minute === minute;
  };
  if (initialAt !== undefined && Number.isFinite(initialAt)) {
    const initial = getLocalDateParts(new Date(initialAt), timeZone);
    if (initial.dateKey === day) {
      if (initial.hour === hour && initial.minute === minute) return initialAt;
      // Keep the original offset across the entire repeated interval, which
      // can span multiple hours. Edits reset seconds; a candidate that no
      // longer maps to the selected wall time falls back to normal resolution.
      const deltaMinutes = (hour - initial.hour) * 60 + minute - initial.minute;
      const edited = (Math.floor(initialAt / 60_000) + deltaMinutes) * 60_000;
      if (matches(edited)) return edited;
    }
  }
  let first: number | null = null;
  for (const sample of [wall - dayMs, wall + dayMs]) {
    const p = getLocalDateParts(new Date(sample), timeZone);
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - sample;
    const candidate = wall - offset;
    if (!matches(candidate)) continue;
    first ??= candidate;
    if (candidate > now) return candidate;
  }
  // Preserve the resolved past date for the caller's normal window check.
  return first;
}

export interface ScheduleChoice {
  key: 'hour' | 'tomorrow' | 'afternoon' | 'monday';
  label: string;
  at: number;
}

export function scheduleChoices(now = new Date(), timeZone = 'device'): ScheduleChoice[] {
  const { dateKey } = getLocalDateParts(now, timeZone);
  const weekday = new Date(dateKey + 'T00:00:00Z').getUTCDay();
  const nextMonday = 8 - (weekday || 7);
  const choices: ScheduleChoice[] = [
    { key: 'hour', label: '1 小时后', at: now.getTime() + 3_600_000 },
  ];
  const presets = [
    ['tomorrow', '明天', 1, '09:00'],
    ['afternoon', '明天', 1, '14:00'],
    ['monday', '下周一', nextMonday, '09:00'],
  ] as const;
  for (const [key, label, days, clock] of presets) {
    const at = scheduleInstant(dateKeyOffset(dateKey, days), clock, timeZone);
    if (at !== null && !choices.some(choice => choice.at === at)) choices.push({ key, label, at });
  }
  return choices;
}
