import {
  getCachedDateTimeFormat,
  getCachedRelativeTimeFormat,
  resolveEffectiveTimeZone,
} from './formatter-cache.ts';
import type {
  DateTimeDisplayMode,
  DateTimeInput,
  DateTimeLocale,
  DateTimePreferences,
  LocalDateParts,
  ParsedDateTime,
} from './types.ts';

export const DEFAULT_DATETIME_PREFERENCES: DateTimePreferences = {
  locale: 'zh-CN',
  timeZone: 'device',
  timeFormat: '24h',
};

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_NO_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function normalizeEpochMs(num: number): number | null {
  if (!Number.isFinite(num)) return null;
  // Heuristic: 10-digit Unix timestamps in seconds vs 13-digit ms
  const abs = Math.abs(num);
  if (abs > 0 && abs < 1e12) return Math.round(num * 1000);
  return Math.round(num);
}

export function getLocalDateParts(date: Date, timeZone: string): LocalDateParts {
  const tz = resolveEffectiveTimeZone(timeZone);
  const fmt = getCachedDateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: '',
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
  };
}

export function getTimeZoneOffsetLabel(date: Date, timeZone: string): string {
  const tz = resolveEffectiveTimeZone(timeZone);
  const fmt = getCachedDateTimeFormat('en-US', {
    timeZone: tz,
    timeZoneName: 'longOffset',
  });
  const raw = fmt.formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  if (raw === 'GMT' || raw === 'UTC') return 'UTC+00:00';
  return raw.replace(/^GMT/, 'UTC');
}

export function parseDateTime(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
): ParsedDateTime | null {
  if (input === null || input === undefined || input === '') return null;
  const tz = resolveEffectiveTimeZone(prefs.timeZone);

  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    const parts = getLocalDateParts(input, tz);
    return {
      kind: 'instant',
      date: input,
      dateKey: parts.dateKey,
      hasTime: true,
      ms: input.getTime(),
      iso: input.toISOString(),
    };
  }

  if (typeof input === 'number') {
    const ms = normalizeEpochMs(input);
    if (ms === null) return null;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    const parts = getLocalDateParts(d, tz);
    return {
      kind: 'instant',
      date: d,
      dateKey: parts.dateKey,
      hasTime: true,
      ms,
      iso: d.toISOString(),
    };
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      return parseDateTime(Number(trimmed), prefs);
    }
    const dateOnlyMatch = trimmed.match(DATE_ONLY_RE);
    if (dateOnlyMatch) {
      const [, y, m, d] = dateOnlyMatch;
      const year = Number(y);
      const month = Number(m);
      const day = Number(d);
      const anchor = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
      if (
        Number.isNaN(anchor.getTime()) ||
        anchor.getUTCFullYear() !== year ||
        anchor.getUTCMonth() !== month - 1 ||
        anchor.getUTCDate() !== day
      ) {
        return null;
      }
      return {
        kind: 'date-only',
        date: anchor,
        dateKey: trimmed,
        hasTime: false,
        ms: anchor.getTime(),
        iso: trimmed,
      };
    }
    const localNoTz = trimmed.match(LOCAL_DATETIME_NO_TZ_RE);
    if (localNoTz) {
      const [, y, m, d, hh, mm, ss] = localNoTz;
      const constructed = new Date(
        Number(y),
        Number(m) - 1,
        Number(d),
        Number(hh),
        Number(mm),
        Number(ss ?? '0'),
      );
      if (Number.isNaN(constructed.getTime())) return null;
      return {
        kind: 'instant',
        date: constructed,
        dateKey: `${y}-${m}-${d}`,
        hasTime: true,
        ms: constructed.getTime(),
        iso: trimmed,
      };
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    const parts = getLocalDateParts(parsed, tz);
    return {
      kind: 'instant',
      date: parsed,
      dateKey: parts.dateKey,
      hasTime: true,
      ms: parsed.getTime(),
      iso: parsed.toISOString(),
    };
  }

  return null;
}

export function dateKeyOffset(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return `${utc.getUTCFullYear()}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}`;
}

export function isSameLocalDay(
  a: DateTimeInput,
  b: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
): boolean {
  const pa = parseDateTime(a, prefs);
  const pb = parseDateTime(b, prefs);
  return Boolean(pa && pb && pa.dateKey === pb.dateKey);
}

export function compareDateTimes(
  a: DateTimeInput,
  b: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
): number {
  const pa = parseDateTime(a, prefs);
  const pb = parseDateTime(b, prefs);
  return (pa?.ms ?? 0) - (pb?.ms ?? 0);
}

function formatClock(
  parsed: ParsedDateTime,
  prefs: DateTimePreferences,
  includeSeconds = false,
): string {
  if (!parsed.hasTime) return '';
  if (parsed.kind === 'date-only') return '';
  const tz = resolveEffectiveTimeZone(prefs.timeZone);
  const hour12 = prefs.timeFormat === '12h';
  if (!hour12) {
    const fmt = getCachedDateTimeFormat(prefs.locale, {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      ...(includeSeconds ? { second: '2-digit' as const } : {}),
      hourCycle: 'h23',
    });
    return fmt.format(parsed.date);
  }
  const fmt = getCachedDateTimeFormat(prefs.locale, {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    ...(includeSeconds ? { second: '2-digit' as const } : {}),
    hourCycle: 'h12',
  });
  return fmt.format(parsed.date);
}

function formatCalendarDate(
  dateKey: string,
  currentYear: number,
  locale: DateTimeLocale,
): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  if (year === currentYear) {
    if (locale === 'zh-CN') return `${month}月${day}日`;
    const anchor = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    return getCachedDateTimeFormat('en-US', {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
    }).format(anchor);
  }
  if (locale === 'zh-CN') return `${year}/${pad2(month)}/${pad2(day)}`;
  return `${pad2(month)}/${pad2(day)}/${year}`;
}

export function getDateGroupKey(
  input: DateTimeInput,
  now: Date = new Date(),
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
): 'today' | 'yesterday' | string | null {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return null;
  const tz = resolveEffectiveTimeZone(prefs.timeZone);
  const nowKey = getLocalDateParts(now, tz).dateKey;
  if (parsed.dateKey === nowKey) return 'today';
  if (parsed.dateKey === dateKeyOffset(nowKey, -1)) return 'yesterday';
  return parsed.dateKey;
}

export function formatDateGroup(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
  now: Date = new Date(),
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  const tz = resolveEffectiveTimeZone(prefs.timeZone);
  const nowParts = getLocalDateParts(now, tz);
  if (parsed.dateKey === nowParts.dateKey) return prefs.locale === 'zh-CN' ? '今天' : 'Today';
  if (parsed.dateKey === dateKeyOffset(nowParts.dateKey, -1)) {
    return prefs.locale === 'zh-CN' ? '昨天' : 'Yesterday';
  }
  return formatCalendarDate(parsed.dateKey, nowParts.year, prefs.locale);
}

export function formatCompactDateTime(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
  now: Date = new Date(),
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  const tz = resolveEffectiveTimeZone(prefs.timeZone);
  const nowParts = getLocalDateParts(now, tz);
  if (parsed.dateKey === nowParts.dateKey && parsed.hasTime) {
    return formatClock(parsed, prefs);
  }
  if (parsed.dateKey === dateKeyOffset(nowParts.dateKey, -1)) {
    return prefs.locale === 'zh-CN' ? '昨天' : 'Yesterday';
  }
  return formatCalendarDate(parsed.dateKey, nowParts.year, prefs.locale);
}

export function formatDetailDateTime(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
  now: Date = new Date(),
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  const dayLabel = formatDateGroup(parsed.dateKey, prefs, now);
  if (!parsed.hasTime) return dayLabel;
  return `${dayLabel} ${formatClock(parsed, prefs)}`;
}

export function formatFullDateTime(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  const tz = parsed.kind === 'date-only' ? 'UTC' : resolveEffectiveTimeZone(prefs.timeZone);
  const weekday = getCachedDateTimeFormat(prefs.locale, {
    timeZone: tz,
    weekday: 'long',
  }).format(parsed.date);

  if (parsed.kind === 'date-only' || !parsed.hasTime) {
    const [year, month, day] = parsed.dateKey.split('-').map(Number);
    if (prefs.locale === 'zh-CN') return `${year}年${month}月${day}日 ${weekday}`;
    const dateStr = getCachedDateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(parsed.date);
    return `${weekday}, ${dateStr}`;
  }

  const p = getLocalDateParts(parsed.date, tz);
  const offset = getTimeZoneOffsetLabel(parsed.date, tz);
  if (prefs.locale === 'zh-CN') {
    const timeStr =
      prefs.timeFormat === '12h'
        ? getCachedDateTimeFormat('zh-CN', {
            timeZone: tz,
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h12',
          }).format(parsed.date)
        : `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
    return `${p.year}年${p.month}月${p.day}日 ${weekday} ${timeStr} (${offset})`;
  }
  const enFull = getCachedDateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: prefs.timeFormat === '12h' ? 'h12' : 'h23',
  }).format(parsed.date);
  return `${enFull} (${offset})`;
}

export function formatRelativeTime(
  input: DateTimeInput,
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
  now: Date = new Date(),
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  if (!parsed.hasTime) return formatDateGroup(parsed.dateKey, prefs, now);

  const diffSec = Math.round((parsed.ms - now.getTime()) / 1000);
  const absSec = Math.abs(diffSec);
  if (absSec < 60) {
    return prefs.locale === 'zh-CN' ? '刚刚' : 'Just now';
  }
  const rtf = getCachedRelativeTimeFormat(prefs.locale, { numeric: 'auto' });
  if (absSec < 3600) {
    return rtf.format(Math.round(diffSec / 60), 'minute').replace(/\s+/g, prefs.locale === 'zh-CN' ? '' : ' ');
  }
  if (absSec < 86400) {
    return rtf.format(Math.round(diffSec / 3600), 'hour').replace(/\s+/g, prefs.locale === 'zh-CN' ? '' : ' ');
  }
  const diffDays = Math.round(diffSec / 86400);
  if (Math.abs(diffDays) <= 30) {
    return rtf.format(diffDays, 'day').replace(/\s+/g, prefs.locale === 'zh-CN' ? '' : ' ');
  }
  return formatCompactDateTime(parsed.date, prefs, now);
}

export function formatDateTime(
  input: DateTimeInput,
  mode: DateTimeDisplayMode = 'compact',
  prefs: DateTimePreferences = DEFAULT_DATETIME_PREFERENCES,
  now: Date = new Date(),
): string {
  const parsed = parseDateTime(input, prefs);
  if (!parsed) return '';
  // Keep calendar dates as dates when delegating; their UTC-noon anchor is not an instant.
  const value = parsed.kind === 'date-only' ? parsed.dateKey : parsed.date;
  switch (mode) {
    case 'compact':
      return formatCompactDateTime(value, prefs, now);
    case 'detail':
      return formatDetailDateTime(value, prefs, now);
    case 'time':
      return formatClock(parsed, prefs);
    case 'date':
      return formatDateGroup(parsed.dateKey, prefs, now);
    case 'precise': {
      const day = formatDateGroup(parsed.dateKey, prefs, now);
      if (!parsed.hasTime) return day;
      const clock = formatClock(parsed, prefs, true);
      return getDateGroupKey(parsed.date, now, prefs) === 'today' ? clock : `${day} ${clock}`;
    }
    case 'relative':
      return formatRelativeTime(value, prefs, now);
    case 'full':
      return formatFullDateTime(value, prefs);
  }
}
