import { dayAt, dayKey } from '../../lib/local-date.ts';
export { dayAt, dayKey };

export type DateBucketKey = 'today' | 'yesterday' | 'week' | 'month' | 'previous' | 'older';

export interface MailTimestampInput {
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

export function mailTimestamp(message: MailTimestampInput): {
  full: string;
  compact: string;
  dateTime: string | undefined;
} {
  const stamp = timestampParts(message);
  if (!stamp) return { full: '', compact: '', dateTime: undefined };
  const { dateLabel, weekday, timeLabel, dateTime } = stamp;
  return {
    full: [dateLabel, weekday, timeLabel].filter(Boolean).join(' '),
    compact: [dateLabel, timeLabel].filter(Boolean).join(' '),
    dateTime,
  };
}

export function mailListTimestamp(
  message: MailTimestampInput,
  now: Date = new Date(),
): { text: string; dateTime: string | undefined } {
  const stamp = timestampParts(message);
  if (!stamp || !message.date) return { text: '', dateTime: undefined };
  const year = message.date.slice(0, 4);
  const day = Number(year) === now.getFullYear() ? stamp.dateLabel : `${year}年${stamp.dateLabel}`;
  return {
    text: message.date === dayKey(now) && stamp.timeLabel ? stamp.timeLabel.padStart(5, '0') : day,
    dateTime: stamp.dateTime,
  };
}

export function mailDetailedTimestamp(message: MailTimestampInput): {
  text: string;
  dateTime: string | undefined;
} {
  const stamp = timestampParts(message);
  if (!stamp) return { text: '', dateTime: undefined };
  const date = new Date(stamp.timeLabel ? stamp.dateTime : `${stamp.dateTime}T12:00:00`);
  const { year, month, day, weekday } = Object.fromEntries(
    chineseLongDay.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  const label = `${year}年${month}月${day}日 ${weekday}`;
  if (!stamp.timeLabel) return { text: label, dateTime: stamp.dateTime };
  const zone = localOffset.formatToParts(date).find((part) => part.type === 'timeZoneName')?.value;
  return {
    text: [label, zone, stamp.timeLabel.padStart(5, '0')].filter(Boolean).join(' '),
    dateTime: stamp.dateTime,
  };
}

const chineseDate = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
});
const chineseClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const chineseLongDay = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'long',
});
const localOffset = new Intl.DateTimeFormat('zh-CN', { timeZoneName: 'shortOffset' });
const clockPattern = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;

export const mailClock = (date: Date): string => chineseClock.format(date);
export const dateOf = (message: MailTimestampInput): string => message.date || '';

export function monthAt(now: Date, ago: number, day: number = 1): string {
  return dayKey(new Date(now.getFullYear(), now.getMonth() - ago, day));
}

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

function timestampParts(message: MailTimestampInput): {
  dateLabel: string;
  weekday: string;
  timeLabel: string;
  dateTime: string;
} | null {
  const { date, clock, time } = message;
  if (!date) return null;
  const day = new Date(date + 'T12:00:00');
  if (Number.isNaN(day.getTime())) return null;
  const parts = Object.fromEntries(
    chineseDate.formatToParts(day).map(({ type, value }) => [type, value]),
  );
  const dateLabel = `${parts.month}月${parts.day}日`;
  const value = clock ?? time ?? '';
  if (!clockPattern.test(value))
    return { dateLabel, weekday: parts.weekday ?? '', timeLabel: '', dateTime: date };
  const [hours, minutes] = value.split(':');
  const timeLabel = `${Number(hours)}:${minutes}`;
  return {
    dateLabel,
    weekday: parts.weekday ?? '',
    timeLabel,
    dateTime: `${date}T${hours.padStart(2, '0')}:${minutes}`,
  };
}
