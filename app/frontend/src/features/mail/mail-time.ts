import {
  formatCompactDateTime,
  formatDateTime,
  formatFullDateTime,
  getCachedDateTimeFormat,
  getDateTimePreferences,
  parseDateTime,
} from '../../lib/datetime/index.ts';
import { dayAt, dayKey, monthAt } from '../../lib/local-date.ts';

export { dayAt, dayKey, monthAt };

export type DateBucketKey = 'today' | 'yesterday' | 'week' | 'month' | 'previous' | 'older';

export interface MailTimestampInput {
  instant?: string;
  date?: string | null;
  clock?: string | null;
  time?: string | null;
}

const groupLabels: Record<DateBucketKey, string> = {
  today: '今天',
  yesterday: '昨天',
  week: '过去 7 天',
  month: '本月早些时候',
  previous: '上个月',
  older: '更早',
};

// Provider and draft projections supply Unix seconds. Keep the instant until rendering.
export function dateFields(timestamp?: number | null): Pick<MailTimestampInput, 'date' | 'instant'> {
  if (timestamp == null) return {};
  const instant = new Date(timestamp * 1000);
  return Number.isNaN(instant.getTime()) ? {} : { date: dayKey(instant), instant: instant.toISOString() };
}

const clockPattern = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;

function normalizedIso(message: MailTimestampInput): string | null {
  if (message.instant) return message.instant;
  if (!message.date) return null;
  if (!parseDateTime(message.date)) return null;
  const clock =
    message.clock && clockPattern.test(message.clock.trim())
      ? message.clock.trim().padStart(5, '0')
      : null;
  return clock ? `${message.date}T${clock}` : message.date;
}

export function mailTimestamp(message: MailTimestampInput): {
  full: string;
  compact: string;
  dateTime: string | undefined;
} {
  const iso = normalizedIso(message);
  if (!iso) return { full: '', compact: '', dateTime: undefined };
  const prefs = getDateTimePreferences();
  const parsed = parseDateTime(iso, prefs);
  if (!parsed) return { full: '', compact: '', dateTime: undefined };
  const [, month, day] = parsed.dateKey.split('-').map(Number);
  const dateLabel = `${month}月${day}日`;
  const timeLabel = parsed.hasTime ? formatDateTime(parsed.date, 'time', prefs) : '';
  const weekday = getCachedDateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'UTC' })
    .format(new Date(parsed.dateKey));
  return {
    full: [dateLabel, weekday, timeLabel].filter(Boolean).join(' '),
    compact: [dateLabel, timeLabel].filter(Boolean).join(' '),
    dateTime: iso,
  };
}

export function mailListTimestamp(
  message: MailTimestampInput,
  now: Date = new Date(),
): { text: string; dateTime: string | undefined } {
  const iso = normalizedIso(message);
  if (!iso) return { text: '', dateTime: undefined };
  const prefs = getDateTimePreferences();
  return {
    text: formatCompactDateTime(iso, prefs, now),
    dateTime: iso,
  };
}

export function mailDetailedTimestamp(message: MailTimestampInput): {
  text: string;
  dateTime: string | undefined;
} {
  const iso = normalizedIso(message);
  if (!iso) return { text: '', dateTime: undefined };
  const prefs = getDateTimePreferences();
  return {
    text: formatFullDateTime(iso, prefs),
    dateTime: iso,
  };
}

export const mailClock = (date: Date): string =>
  formatDateTime(date, 'time', getDateTimePreferences());

export const dateOf = (message: MailTimestampInput): string => message.date || '';

export function dateBuckets(now: Date = new Date()): (date?: string | null) => DateBucketKey {
  const today = dayAt(now, 0);
  const yesterday = dayAt(now, 1);
  const week = dayAt(now, 6);
  const month = monthAt(now, 0);
  const previous = monthAt(now, 1);
  return (date) => {
    if (!date) return 'older';
    if (date >= today) return 'today';
    if (date === yesterday) return 'yesterday';
    if (date >= week) return 'week';
    if (date >= month) return 'month';
    return date >= previous ? 'previous' : 'older';
  };
}

export function dateGroup(now: Date = new Date()): (date?: string | null) => string {
  const bucket = dateBuckets(now);
  return (date) => groupLabels[bucket(date)];
}
