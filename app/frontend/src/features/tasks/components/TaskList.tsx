import { Spinner } from '@/components/ui/spinner';
import { AlertCircle, Mail, MessagesSquare, PackageCheck, RefreshCw, Sparkles, UserRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime';
import type { TaskOriginType, TaskRecord, TaskStatus } from '@/services/tasks';
import {
  isTaskOverdue,
  TASK_ORIGIN_TYPE_META,
  toDueValueForDateTimeText,
} from '../task-status';
import { TaskPriorityBadge, TaskStatusPicker } from './TaskStatusPicker';

export interface TaskListProps {
  tasks: TaskRecord[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  refreshing?: boolean;
  filtered: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onOpenTask: (task: TaskRecord) => void;
  onToggleComplete: (task: TaskRecord) => void;
  onStatusChange: (task: TaskRecord, status: TaskStatus) => void;
  onCreateNew: () => void;
}

function OriginIcon({ origin }: { origin: TaskOriginType }) {
  const cls = 'size-3.5 shrink-0 text-muted-foreground';
  switch (origin) {
    case 'mail':
      return <Mail className={cls} aria-hidden="true" />;
    case 'chat':
      return <MessagesSquare className={cls} aria-hidden="true" />;
    case 'customer':
      return <UserRound className={cls} aria-hidden="true" />;
    case 'order':
      return <PackageCheck className={cls} aria-hidden="true" />;
    case 'routine':
      return <Sparkles className={cls} aria-hidden="true" />;
    default:
      return null;
  }
}

export function TaskList({
  tasks,
  loading,
  error,
  hasMore,
  loadingMore,
  refreshing,
  filtered,
  onRetry,
  onLoadMore,
  onOpenTask,
  onToggleComplete,
  onStatusChange,
  onCreateNew,
}: TaskListProps) {
  if (loading && tasks.length === 0) {
    return (
      <div className="space-y-2 p-4" aria-label="正在加载待办列表" aria-busy="true">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="flex items-center justify-between gap-4 rounded-lg border border-border px-3 py-2.5"
          >
            <div className="space-y-1.5">
              <Skeleton className="h-4 w-64" />
              <Skeleton className="h-3 w-40" />
            </div>
            <Skeleton className="h-7 w-24" />
          </div>
        ))}
      </div>
    );
  }

  if (error && tasks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-10 text-center">
        <AlertCircle className="size-8 text-destructive" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium">无法加载待办列表</p>
          <p className="text-xs text-muted-foreground">{error}</p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
          重试
        </Button>
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-12 text-center">
        <div className="space-y-1">
          <p className="text-sm font-medium">
            {filtered ? '没有符合筛选条件的待办' : '暂无待办事项'}
          </p>
          <p className="text-xs text-muted-foreground">
            {filtered
              ? '尝试调整搜索词或切换筛选状态。'
              : '您可以直接新建待办，或从邮件、社媒会话与客户资料中一键添加。'}
          </p>
        </div>
        {!filtered ? (
          <Button type="button" size="sm" onClick={onCreateNew}>
            新建待办
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col" aria-busy={refreshing || undefined}>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-left text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2.5">待办事项</th>
              <th className="w-32 px-3 py-2.5">状态</th>
              <th className="w-40 px-3 py-2.5">负责人</th>
              <th className="w-36 px-4 py-2.5 text-right">截止时间</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {tasks.map((task) => {
              const completed = task.status === 'completed';
              const cancelled = task.status === 'cancelled';
              const muted = completed || cancelled;
              const overdue = isTaskOverdue(
                task.dueAt,
                task.dueHasTime,
                task.status,
              );
              const dueDisplay = toDueValueForDateTimeText(
                task.dueAt,
                task.dueHasTime,
              );
              const linkSummary = task.links[0]?.label || task.orderRef || null;

              return (
                <tr
                  key={task.id}
                  onClick={() => onOpenTask(task)}
                  className="group cursor-pointer transition-colors hover:bg-muted/40"
                >
                  <td className="px-4 py-2.5">
                    <div className="flex items-start gap-2.5">
                      <div
                        className="pt-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Checkbox
                          checked={completed}
                          aria-label={`标记「${task.title}」为已完成`}
                          onCheckedChange={() => onToggleComplete(task)}
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`truncate font-medium ${
                              muted
                                ? 'text-muted-foreground line-through'
                                : 'text-foreground'
                            }`}
                          >
                            {task.title}
                          </span>
                          <TaskPriorityBadge priority={task.priority} />
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {task.customerLabel ? (
                            <span className="truncate max-w-[180px]">
                              {task.customerLabel}
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1">
                            <OriginIcon origin={task.originType} />
                            {TASK_ORIGIN_TYPE_META[task.originType].label}
                          </span>
                          {linkSummary ? (
                            <span className="truncate max-w-[220px] opacity-85">
                              · {linkSummary}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td
                    className="px-3 py-2.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <TaskStatusPicker
                      compact
                      value={task.status}
                      onChange={(next) => onStatusChange(task, next)}
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    {task.assignee ? (
                      <div className="flex items-center gap-2 min-w-0">
                        <ContactAvatar
                          displayName={task.assignee}
                          className="size-6 shrink-0 text-[11px]"
                        />
                        <span className="truncate text-xs text-foreground">
                          {task.assignee}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">未分配</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right text-xs">
                    {dueDisplay ? (
                      <span
                        className={
                          overdue
                            ? 'font-medium text-destructive'
                            : 'text-muted-foreground'
                        }
                      >
                        <DateTimeText value={dueDisplay} mode="compact" />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {hasMore ? (
        <div className="flex justify-center border-t border-border p-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? <><Spinner aria-hidden="true" />正在加载…</> : '加载更多'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
