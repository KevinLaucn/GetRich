import { dayAt, dayKey } from '../../lib/local-date.js';
export { dayAt, dayKey };

const groupLabels = {
  today: '今天',
  yesterday: '昨天',
  week: '过去 7 天',
  month: '本月早些时候',
  previous: '上个月',
  older: '更早',
};

export function mailTimestamp(message) {
  const stamp = timestampParts(message);
  if (!stamp) return { full: '', compact: '', dateTime: undefined };
  const { dateLabel, weekday, timeLabel, dateTime } = stamp;
  return {
    full: [dateLabel, weekday, timeLabel].filter(Boolean).join(' '),
    compact: [dateLabel, timeLabel].filter(Boolean).join(' '),
    dateTime,
  };
}

export function mailListTimestamp(message, now = new Date()) {
  const stamp = timestampParts(message);
  if (!stamp) return { text: '', dateTime: undefined };
  const year = message.date.slice(0, 4);
  const day = Number(year) === now.getFullYear() ? stamp.dateLabel : `${year}年${stamp.dateLabel}`;
  return {
    text: message.date === dayKey(now) && stamp.timeLabel ? stamp.timeLabel.padStart(5, '0') : day,
    dateTime: stamp.dateTime,
  };
}

export function mailDetailedTimestamp(message) {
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

export const mailClock = (date) => chineseClock.format(date);
export const dateOf = (message) => message.date || '';

export function monthAt(now, ago, day = 1) {
  return dayKey(new Date(now.getFullYear(), now.getMonth() - ago, day));
}

export function dateBuckets(now = new Date()) {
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

export function dateGroup(now = new Date()) {
  const bucket = dateBuckets(now);
  return (date) => groupLabels[bucket(date)];
}

function timestampParts(message) {
  const { date, clock, time } = message;
  const day = new Date(date + 'T12:00:00');
  if (!date || Number.isNaN(day.getTime())) return null;
  const parts = Object.fromEntries(
    chineseDate.formatToParts(day).map(({ type, value }) => [type, value]),
  );
  const dateLabel = `${parts.month}月${parts.day}日`;
  const value = clock ?? time ?? '';
  if (!clockPattern.test(value))
    return { dateLabel, weekday: parts.weekday, timeLabel: '', dateTime: date };
  const [hours, minutes] = value.split(':');
  const timeLabel = `${Number(hours)}:${minutes}`;
  return {
    dateLabel,
    weekday: parts.weekday,
    timeLabel,
    dateTime: `${date}T${hours.padStart(2, '0')}:${minutes}`,
  };
}
