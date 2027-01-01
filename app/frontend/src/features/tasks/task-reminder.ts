import type { TaskReminderPreset, TaskReminderRecord } from '@/generated/api';

export interface TaskReminderValue {
  preset: TaskReminderPreset;
  customLocal: string;
}

export function toLocalDateTimeInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shouldUpdateTaskReminder(
  value: TaskReminderValue,
  saved?: Pick<TaskReminderRecord, 'status' | 'preset' | 'remindAt'> | null,
): boolean {
  if (saved?.status !== 'scheduled') return value.preset !== 'none';
  if (saved.preset !== value.preset) return true;
  return saved.preset === 'custom' && value.customLocal !== toLocalDateTimeInput(saved.remindAt);
}
