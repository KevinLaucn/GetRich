import { CheckCircle2, Circle, Clock, PauseCircle, XCircle } from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/reui/badge';
import type { TaskPriority, TaskStatus } from '@/services/tasks';
import { TASK_PRIORITY_META, TASK_STATUS_META } from '../task-status';

export function TaskStatusIcon({
  status,
  className = 'size-4',
}: {
  status: TaskStatus;
  className?: string;
}) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className={`${className} text-success-foreground`} aria-hidden="true" />;
    case 'in_progress':
      return <Clock className={`${className} text-primary`} aria-hidden="true" />;
    case 'waiting':
      return <PauseCircle className={`${className} text-warning-foreground`} aria-hidden="true" />;
    case 'cancelled':
      return <XCircle className={`${className} text-muted-foreground`} aria-hidden="true" />;
    default:
      return <Circle className={`${className} text-muted-foreground`} aria-hidden="true" />;
  }
}

export function TaskPriorityBadge({ priority }: { priority: TaskPriority }) {
  if (priority === 'normal' || priority === 'low') {
    return null;
  }
  return (
    <Badge
      variant={priority === 'urgent' ? 'destructive' : 'secondary'}
      className="h-5 px-1.5 text-[11px] font-medium"
    >
      {TASK_PRIORITY_META[priority].label}
    </Badge>
  );
}

export function TaskStatusPicker({
  value,
  disabled,
  onChange,
  compact = false,
}: {
  value: TaskStatus;
  disabled?: boolean;
  onChange: (next: TaskStatus) => void;
  compact?: boolean;
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next: string | null) => {
        if (next) onChange(next as TaskStatus);
      }}
    >
      <SelectTrigger
        size={compact ? 'sm' : 'default'}
        aria-label="任务状态"
        className={compact ? 'h-7 w-[110px] text-xs' : 'w-full'}
      >
        <SelectValue>{TASK_STATUS_META[value].label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(TASK_STATUS_META) as TaskStatus[]).map((key) => (
          <SelectItem key={key} value={key}>
            <span className="inline-flex items-center gap-1.5">
              <TaskStatusIcon status={key} className="size-3.5" />
              {TASK_STATUS_META[key].label}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
