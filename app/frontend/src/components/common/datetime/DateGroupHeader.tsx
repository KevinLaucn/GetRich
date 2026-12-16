import { cn } from 'cn';
import { formatDateGroup, useDateTimeState, type DateTimeInput } from '@/lib/datetime';

export interface DateGroupHeaderProps {
  value?: DateTimeInput;
  label?: string;
  className?: string;
}

export function DateGroupHeader({ value, label, className }: DateGroupHeaderProps) {
  const { prefs, nowMs } = useDateTimeState();
  const text = label ?? (value !== undefined ? formatDateGroup(value, prefs, new Date(nowMs)) : '');
  if (!text) return null;
  return (
    <div
      className={cn(
        'flex h-(--size-list-group-header) items-center px-2 text-xs font-medium text-muted-foreground',
        className,
      )}
    >
      {text}
    </div>
  );
}
