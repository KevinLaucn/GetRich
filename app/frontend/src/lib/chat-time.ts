import {
  formatCompactDateTime,
  formatDateTime,
  getCachedDateTimeFormat,
  getDateTimePreferences,
  parseDateTime,
  resolveEffectiveTimeZone,
} from './datetime/index.ts';
import { dayAt, dayKey } from './local-date.ts';

const clockPattern = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;

export interface ChatTimeInput {
  sentAt?: string | number | Date | null;
  date?: string | null;
  time?: string | null;
}

export interface ChatTimeResult {
  day: string;
  time: string;
  label: string;
  dateTime: string | undefined;
}

export function chatTime(
  { sentAt, date, time }: ChatTimeInput,
  now: Date = new Date(),
): ChatTimeResult {
  const prefs = getDateTimePreferences();
  const tz = resolveEffectiveTimeZone(prefs.timeZone);
  const exact = sentAt ? parseDateTime(sentAt, prefs) : null;
  const day = exact ? exact.dateKey : date ?? '';
  const clock24 = getCachedDateTimeFormat('zh-CN', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const clock = exact ? clock24.format(exact.date) : time ?? '';
  const knownClock = clock && clockPattern.test(clock) ? clock.padStart(5, '0') : '';
  const knownDay = day && parseDateTime(day, prefs) ? day : '';
  const today = dayKey(now);
  const yesterday = dayAt(now, 1);

  let dateText = '';
  if (knownDay) {
    const [year, month, dayOfMonth] = knownDay.split('-').map(Number);
    dateText =
      (year === now.getFullYear() ? '' : `${year}年`) + `${month}月${dayOfMonth}日`;
  }

  const instant =
    exact?.date ?? (knownClock ? new Date(`${knownDay || today}T${knownClock}`) : null);
  const clockText =
    knownClock && instant && !Number.isNaN(instant.getTime())
      ? getCachedDateTimeFormat(prefs.locale, {
          timeZone: exact ? tz : undefined,
          hour: 'numeric',
          minute: '2-digit',
          hourCycle: 'h12',
        }).format(instant)
      : '';

  const group =
    knownDay === today ? '今天' : knownDay === yesterday ? '昨天' : dateText || '日期未记录';

  const compactTime =
    knownDay && knownDay !== today
      ? formatCompactDateTime(exact?.date ?? knownDay, prefs, now)
      : knownClock
        ? formatDateTime(instant ?? new Date(`${today}T${knownClock}`), 'time', prefs, now)
        : dateText;

  return {
    day: group,
    time: knownDay && knownDay !== today ? group : compactTime || dateText,
    label: [dateText, clockText].filter(Boolean).join(' '),
    dateTime:
      exact?.iso ?? (knownDay ? knownDay + (knownClock ? `T${knownClock}` : '') : undefined),
  };
}
