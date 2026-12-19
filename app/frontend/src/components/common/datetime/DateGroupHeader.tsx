import { WorkspaceListHeader } from '@/components/common/WorkspaceSplit';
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
    <WorkspaceListHeader className={className}>
      {text}
    </WorkspaceListHeader>
  );
}
