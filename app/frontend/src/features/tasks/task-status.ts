import type {
  TaskActionType,
  TaskOriginType,
  TaskPriority,
  TaskReminderPreset,
  TaskStatus,
} from '@/generated/api';

export const TASK_STATUS_META: Record<
  TaskStatus,
  {
    label: string;
    shortLabel: string;
    tone: 'neutral' | 'info' | 'warning' | 'success' | 'muted';
  }
> = {
  not_started: { label: '未开始', shortLabel: '未开始', tone: 'neutral' },
  in_progress: { label: '进行中', shortLabel: '进行中', tone: 'info' },
  waiting: { label: '待确认', shortLabel: '待确认', tone: 'warning' },
  completed: { label: '已完成', shortLabel: '已完成', tone: 'success' },
  cancelled: { label: '已取消', shortLabel: '已取消', tone: 'muted' },
};

export const TASK_BOARD_COLUMNS: readonly TaskStatus[] = [
  'not_started',
  'in_progress',
  'waiting',
  'completed',
];

export const TASK_PRIORITY_META: Record<
  TaskPriority,
  { label: string; rank: number }
> = {
  urgent: { label: '紧急', rank: 0 },
  high: { label: '高', rank: 1 },
  normal: { label: '普通', rank: 2 },
  low: { label: '低', rank: 3 },
};

export const TASK_ACTION_TYPE_META: Record<
  TaskActionType,
  { label: string }
> = {
  reply_mail: { label: '回复邮件' },
  continue_chat: { label: '继续聊天' },
  check_order: { label: '核对订单' },
  internal: { label: '内部处理' },
};

export const TASK_ORIGIN_TYPE_META: Record<
  TaskOriginType,
  { label: string }
> = {
  manual: { label: '手动创建' },
  mail: { label: '邮件' },
  chat: { label: '社媒消息' },
  customer: { label: '客户' },
  order: { label: '订单' },
  routine: { label: '例行规则' },
};

export const TASK_REMINDER_PRESETS: readonly {
  value: TaskReminderPreset;
  label: string;
  requiresDue: boolean;
}[] = [
  { value: 'none', label: '不提醒', requiresDue: false },
  { value: 'at_due', label: '到期时', requiresDue: true },
  { value: 'before10m', label: '提前 10 分钟', requiresDue: true },
  { value: 'before30m', label: '提前 30 分钟', requiresDue: true },
  { value: 'before1h', label: '提前 1 小时', requiresDue: true },
  { value: 'before1d', label: '提前 1 天', requiresDue: true },
  { value: 'custom', label: '自定义提醒时间', requiresDue: false },
];

export function isTaskOpen(status: TaskStatus): boolean {
  return status !== 'completed' && status !== 'cancelled';
}

export function isTaskOverdue(
  dueAt: string | null | undefined,
  dueHasTime: boolean,
  status: TaskStatus,
  nowMs = Date.now(),
): boolean {
  if (!dueAt || !isTaskOpen(status)) return false;
  const parsed = Date.parse(dueAt);
  if (Number.isNaN(parsed)) return false;
  if (dueHasTime) {
    return parsed < nowMs;
  }
  const dueDate = new Date(parsed);
  const nowDate = new Date(nowMs);
  const dueDay = `${dueDate.getFullYear()}-${dueDate.getMonth()}-${dueDate.getDate()}`;
  const today = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
  if (dueDay === today) return false;
  return parsed < new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
}

export function isTaskDueToday(
  dueAt: string | null | undefined,
  status: TaskStatus,
  nowMs = Date.now(),
): boolean {
  if (!dueAt || !isTaskOpen(status)) return false;
  const parsed = Date.parse(dueAt);
  if (Number.isNaN(parsed)) return false;
  const d = new Date(parsed);
  const now = new Date(nowMs);
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

export function toDueValueForDateTimeText(
  dueAt: string | null | undefined,
  dueHasTime: boolean,
): string | null {
  if (!dueAt) return null;
  if (!dueHasTime) {
    const d = new Date(dueAt);
    if (!Number.isNaN(d.getTime())) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
  }
  return dueAt;
}
