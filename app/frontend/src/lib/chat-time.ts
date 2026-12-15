import { dayAt, dayKey } from './local-date.ts';

const clock24 = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const clock12 = new Intl.DateTimeFormat('zh-CN', {
  hour: 'numeric', minute: '2-digit', hourCycle: 'h12',
});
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
  const stored = sentAt ? new Date(sentAt) : null;
  const exact = stored && !Number.isNaN(stored.getTime()) ? stored : null;
  const day = exact ? dayKey(exact) : date;
  const clock = exact ? clock24.format(exact) : time;
  const knownClock = clock && clockPattern.test(clock) ? clock.padStart(5, '0') : '';
  const dateOnly = day ? new Date(day + 'T12:00:00') : null;
  const knownDay = dateOnly && !Number.isNaN(dateOnly.getTime()) && day ? day : '';
  const today = dayKey(now), yesterday = dayAt(now, 1);
  const [year, month, dayOfMonth] = knownDay.split('-').map(Number);
  const dateText = knownDay
    ? (year === now.getFullYear() ? '' : year + '年') + month + '月' + dayOfMonth + '日'
    : '';
  const clockText = knownClock
    ? clock12.format(exact ?? new Date((knownDay || today) + 'T' + knownClock))
    : '';
  const group = knownDay === today ? '今天' : knownDay === yesterday ? '昨天' : dateText || '日期未记录';
  return {
    day: group,
    time: knownDay && knownDay !== today ? group : knownClock || dateText,
    label: [dateText, clockText].filter(Boolean).join(' '),
    dateTime: exact?.toISOString() ?? (knownDay ? knownDay + (knownClock ? 'T' + knownClock : '') : undefined),
  };
}
