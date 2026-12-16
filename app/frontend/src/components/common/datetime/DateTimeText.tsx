import { cn } from 'cn';
import { ActionTooltip, type ActionTooltipSide } from '@/components/common/ActionTooltip';
import {
  formatDateTime,
  formatFullDateTime,
  parseDateTime,
  useDateTimeState,
  type DateTimeDisplayMode,
  type DateTimeInput,
} from '@/lib/datetime';

export interface DateTimeTextProps {
  value: DateTimeInput;
  mode?: DateTimeDisplayMode;
  tooltip?: boolean;
  tooltipSide?: ActionTooltipSide;
  fallback?: string;
  className?: string;
}

export function DateTimeText({
  value,
  mode = 'compact',
  tooltip = mode !== 'full',
  tooltipSide = 'top',
  fallback = '',
  className,
}: DateTimeTextProps) {
  const { prefs, nowMs } = useDateTimeState();
  const parsed = parseDateTime(value, prefs);
  if (!parsed) {
    return fallback ? <span className={className}>{fallback}</span> : null;
  }
  const now = new Date(nowMs);
  const label = formatDateTime(parsed.kind === 'date-only' ? parsed.dateKey : parsed.date, mode, prefs, now);
  if (!label) {
    return fallback ? <span className={className}>{fallback}</span> : null;
  }

  const timeElement = (
    <time
      dateTime={parsed.iso}
      tabIndex={tooltip ? 0 : undefined}
      className={cn(
        'whitespace-nowrap',
        tooltip && 'focus-visible:outline-none focus-visible:underline',
        className,
      )}
    >
      {label}
    </time>
  );

  if (!tooltip) return timeElement;

  const fullLabel = formatFullDateTime(
    parsed.kind === 'date-only' ? parsed.dateKey : parsed.date,
    prefs,
  );
  if (!fullLabel) return timeElement;

  return <ActionTooltip side={tooltipSide} label={fullLabel} trigger={timeElement} />;
}
