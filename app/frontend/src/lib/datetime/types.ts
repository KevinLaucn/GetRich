export type DateTimeInput = Date | number | string | null | undefined;

export type DateTimeDisplayMode = 'compact' | 'detail' | 'time' | 'date' | 'relative' | 'precise' | 'full';

export type TimeFormatPreference = '24h' | '12h';

export type DateTimeLocale = 'zh-CN' | 'en-US';

export interface DateTimePreferences {
  locale: DateTimeLocale;
  timeZone: string;
  timeFormat: TimeFormatPreference;
}

export interface ParsedDateTime {
  kind: 'instant' | 'date-only';
  date: Date;
  /** YYYY-MM-DD in the original string for date-only, or resolved in target timeZone */
  dateKey: string;
  hasTime: boolean;
  ms: number;
  iso: string;
}

export interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: string;
  dateKey: string;
}
