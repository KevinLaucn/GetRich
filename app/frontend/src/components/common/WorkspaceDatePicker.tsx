import { useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { zhCN } from 'react-day-picker/locale';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

function parseDay(value?: string): Date | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(Number);
  const result = new Date(year, month - 1, day);
  return result.getFullYear() === year && result.getMonth() === month - 1 && result.getDate() === day
    ? result
    : undefined;
}

function formatDay(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export interface WorkspaceDatePickerProps {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  min?: string;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  className?: string;
  'aria-label'?: string;
}

/** Date-only control: keep the chosen calendar day as YYYY-MM-DD, without an implicit UTC conversion. */
export function WorkspaceDatePicker({
  id,
  value,
  onValueChange,
  min,
  disabled = false,
  required = false,
  placeholder = '选择日期',
  className,
  'aria-label': ariaLabel,
}: WorkspaceDatePickerProps) {
  const [open, setOpen] = useState(false);
  const day = parseDay(value);
  const minDay = parseDay(min);

  function change(next?: Date) {
    if ((!next && required) || (next && minDay && next < minDay)) return;
    onValueChange(next ? formatDay(next) : '');
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            id={id}
            variant="outline"
            disabled={disabled}
            aria-label={ariaLabel}
            className={cn('w-full min-w-0 justify-between font-normal', !day && 'text-muted-foreground', className)}
          />
        }
      >
        <span className="min-w-0 truncate tabular-nums">{day ? formatDay(day).replaceAll('-', '/') : placeholder}</span>
        <CalendarDays data-icon="inline-end" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto">
        <Calendar
          mode="single"
          locale={zhCN}
          selected={day}
          defaultMonth={day ?? minDay}
          startMonth={minDay}
          disabled={minDay ? { before: minDay } : undefined}
          showOutsideDays={false}
          onSelect={change}
        />
        {!required && day && (
          <Button type="button" variant="ghost" size="sm" onClick={() => change()}>
            清除日期
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}
