import { scheduledFolder } from '../../services/mail-routing.ts';
export { scheduledFolder };

const localClockFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function localScheduleDate(
  day: Date | string | number | null | undefined,
  hours: string,
  minutes: string,
): Date | null {
  if (!day || !/^\d{1,2}$/.test(hours) || !/^\d{1,2}$/.test(minutes)) return null;
  const h = Number(hours);
  const m = Number(minutes);
  if (h > 23 || m > 59) return null;
  const date = new Date(day);
  date.setHours(h, m, 0, 0);
  // Reject skipped local times at a daylight-saving transition, rather than
  // silently shifting the time the user picked.
  return date.getHours() === h && date.getMinutes() === m ? date : null;
}

export function utcOffsetLabel(offsetMinutes: number): string {
  const minutes = Math.abs(offsetMinutes);
  if (minutes === 0) return 'UTC+0';
  const whole = Math.floor(minutes / 60);
  const fraction = minutes % 60;
  return `UTC${offsetMinutes < 0 ? '−' : '+'}${whole}${fraction ? ':' + String(fraction).padStart(2, '0') : ''}`;
}

export function formatLocalSchedule(date: Date): string {
  return `${localClockFormat.format(date)} · ${utcOffsetLabel(-date.getTimezoneOffset())}`;
}

export interface MailScheduleChoice {
  key: 'hour' | 'tomorrow';
  label: string;
  at: number;
}

export function mailScheduleChoices(now: Date = new Date()): MailScheduleChoice[] {
  const later = new Date(now);
  later.setMinutes(later.getMinutes() + 60);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { key: 'hour', label: '1 小时后', at: later.getTime() },
    { key: 'tomorrow', label: '明天 09:00', at: tomorrow.getTime() },
  ];
}

export interface SchedulableMail {
  folder: string;
  scheduleAt?: number | null;
}

export function dueLocalMail<T extends SchedulableMail>(
  rows: T[],
  now: number,
  sentFields: Partial<T>,
): T[] {
  let changed = false;
  const next = rows.map((message) => {
    if (
      message.folder !== scheduledFolder ||
      !(typeof message.scheduleAt === 'number' && message.scheduleAt > 0 && message.scheduleAt <= now)
    ) {
      return message;
    }
    changed = true;
    return { ...message, ...sentFields, folder: '已发送', scheduleAt: null };
  });
  return changed ? next : rows;
}
