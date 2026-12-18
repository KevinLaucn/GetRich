import { Bell } from 'lucide-react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { TaskReminderPreset } from '@/generated/api';
import { TASK_REMINDER_PRESETS } from '../task-status';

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

export function TaskReminderField({
  value,
  hasDueAt,
  disabled,
  onChange,
}: {
  value: TaskReminderValue;
  hasDueAt: boolean;
  disabled?: boolean;
  onChange: (next: TaskReminderValue) => void;
}) {
  const activePreset =
    TASK_REMINDER_PRESETS.find((item) => item.value === value.preset) ??
    TASK_REMINDER_PRESETS[0];

  return (
    <div className="space-y-2">
      <Select
        value={value.preset}
        disabled={disabled}
        onValueChange={(next: string | null) => {
          if (!next) return;
          onChange({
            ...value,
            preset: next as TaskReminderPreset,
          });
        }}
      >
        <SelectTrigger aria-label="提醒设置" className="w-full">
          <span className="inline-flex items-center gap-1.5">
            <Bell className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <SelectValue>{activePreset.label}</SelectValue>
          </span>
        </SelectTrigger>
        <SelectContent>
          {TASK_REMINDER_PRESETS.map((item) => (
            <SelectItem
              key={item.value}
              value={item.value}
              disabled={item.requiresDue && !hasDueAt}
            >
              {item.label}
              {item.requiresDue && !hasDueAt ? '（需先设截止时间）' : ''}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value.preset === 'custom' ? (
        <Input
          type="datetime-local"
          aria-label="自定义提醒时间"
          disabled={disabled}
          value={value.customLocal}
          onChange={(e) => onChange({ ...value, customLocal: e.target.value })}
        />
      ) : null}
    </div>
  );
}
