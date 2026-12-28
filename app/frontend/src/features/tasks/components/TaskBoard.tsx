import { Spinner } from '@/components/ui/spinner';
import { useState } from 'react';
import {
  DndContext,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime';
import type { TaskRecord, TaskStatus, TaskSummaryResponse } from '@/services/tasks';
import { useTaskBoardColumn } from '../hooks/useTasks';
import {
  isTaskOverdue,
  TASK_BOARD_COLUMNS,
  TASK_ORIGIN_TYPE_META,
  TASK_STATUS_META,
  toDueValueForDateTimeText,
} from '../task-status';
import { TaskPriorityBadge, TaskStatusIcon, TaskStatusPicker } from './TaskStatusPicker';

export interface TaskBoardProps {
  scope: string;
  search: string;
  dueToday?: boolean;
  summary?: TaskSummaryResponse;
  enabled: boolean;
  demoTasks?: TaskRecord[];
  onOpenTask: (task: TaskRecord) => void;
  onQuickCreate: (status: TaskStatus) => void;
  onStatusChange: (task: TaskRecord, nextStatus: TaskStatus) => Promise<void>;
}

function columnSummaryCount(
  status: TaskStatus,
  summary?: TaskSummaryResponse,
  fallbackLen = 0,
): number {
  if (!summary) return fallbackLen;
  switch (status) {
    case 'not_started':
      return summary.notStartedCount;
    case 'in_progress':
      return summary.inProgressCount;
    case 'waiting':
      return summary.waitingCount;
    case 'completed':
      return summary.completedCount;
    case 'cancelled':
      return summary.cancelledCount;
  }
}

function DraggableTaskCard({
  task,
  onOpen,
  onStatusChange,
}: {
  task: TaskRecord;
  onOpen: (task: TaskRecord) => void;
  onStatusChange: (task: TaskRecord, nextStatus: TaskStatus) => Promise<void>;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: task.id,
    data: { task },
  });

  const overdue = isTaskOverdue(task.dueAt, task.dueHasTime, task.status);
  const dueDisplay = toDueValueForDateTimeText(task.dueAt, task.dueHasTime);
  const style = transform
    ? {
        transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`,
      }
    : undefined;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      onClick={() => onOpen(task)}
      className={`cursor-grab rounded-lg border border-border bg-card p-3 shadow-xs transition-shadow hover:border-ring/50 hover:shadow-sm ${
        isDragging ? 'opacity-60 shadow-md ring-1 ring-primary' : ''
      }`}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="truncate">
          {task.customerLabel || TASK_ORIGIN_TYPE_META[task.originType].label}
        </span>
        <TaskPriorityBadge priority={task.priority} />
      </div>

      <p
        className={`line-clamp-2 text-sm font-medium ${
          task.status === 'completed'
            ? 'text-muted-foreground line-through'
            : 'text-foreground'
        }`}
      >
        {task.title}
      </p>

      <div className="mt-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {task.assignee ? (
            <ContactAvatar displayName={task.assignee} className="size-5 text-[10px]" />
          ) : null}
          {dueDisplay ? (
            <span
              className={`text-[11px] ${
                overdue ? 'font-medium text-destructive' : 'text-muted-foreground'
              }`}
            >
              <DateTimeText value={dueDisplay} mode="compact" />
            </span>
          ) : null}
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <TaskStatusPicker
            compact
            value={task.status}
            onChange={(next) => void onStatusChange(task, next)}
          />
        </div>
      </div>
    </div>
  );
}

function BoardColumn({
  scope,
  status,
  search,
  dueToday = false,
  summary,
  enabled,
  demoTasks,
  optimisticMovedOut,
  optimisticMovedIn,
  onOpenTask,
  onQuickCreate,
  onStatusChange,
}: {
  scope: string;
  status: TaskStatus;
  search: string;
  dueToday?: boolean;
  summary?: TaskSummaryResponse;
  enabled: boolean;
  demoTasks?: TaskRecord[];
  optimisticMovedOut: Set<string>;
  optimisticMovedIn: TaskRecord[];
  onOpenTask: (task: TaskRecord) => void;
  onQuickCreate: (status: TaskStatus) => void;
  onStatusChange: (task: TaskRecord, nextStatus: TaskStatus) => Promise<void>;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: status });
  const query = useTaskBoardColumn(scope, status, search, enabled && !demoTasks, dueToday);

  const serverItems = demoTasks
    ? demoTasks.filter((t) => t.status === status)
    : (query.data?.pages.flatMap((p) => p.items) ?? []);

  const mergedItems: TaskRecord[] = [];
  const seen = new Set<string>();
  for (const t of optimisticMovedIn) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      mergedItems.push(t);
    }
  }
  for (const t of serverItems) {
    if (!optimisticMovedOut.has(t.id) && !seen.has(t.id)) {
      seen.add(t.id);
      mergedItems.push(t);
    }
  }

  const count =
    demoTasks || dueToday || search.trim()
      ? mergedItems.length
      : columnSummaryCount(status, summary, mergedItems.length);

  return (
    <div
      ref={setNodeRef}
      className={`flex min-h-[380px] min-w-[270px] flex-1 flex-col rounded-xl border border-border bg-muted/25 transition-colors ${
        isOver ? 'border-primary/60 bg-primary/5' : ''
      }`}
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <TaskStatusIcon status={status} className="size-4" />
          <span className="text-sm font-medium">{TASK_STATUS_META[status].label}</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {count}
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`在${TASK_STATUS_META[status].label}新建待办`}
          onClick={() => onQuickCreate(status)}
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <div className="flex flex-1 flex-col gap-2.5 p-2.5" aria-busy={query.isPlaceholderData || undefined}>
        {query.isLoading && mergedItems.length === 0 ? (
          <div className="space-y-2">
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-20 w-full rounded-lg" />
          </div>
        ) : enabled && !demoTasks && query.isError && mergedItems.length === 0 ? (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
            <p>暂时无法加载待办</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          </div>
        ) : mergedItems.length === 0 ? (
          <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            拖放待办至此列，或点击右上角 + 新建
          </div>
        ) : (
          mergedItems.map((task) => (
            <DraggableTaskCard
              key={task.id}
              task={task}
              onOpen={onOpenTask}
              onStatusChange={onStatusChange}
            />
          ))
        )}

        {!demoTasks && query.hasNextPage && !query.isPlaceholderData ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
            className="mt-1 w-full text-xs text-muted-foreground"
          >
            {query.isFetchingNextPage ? <><Spinner aria-hidden="true" />加载中…</> : '加载更多'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function TaskBoard({
  scope,
  search,
  dueToday = false,
  summary,
  enabled,
  demoTasks,
  onOpenTask,
  onQuickCreate,
  onStatusChange,
}: TaskBoardProps) {
  const [optimisticMoves, setOptimisticMoves] = useState<
    Record<string, { task: TaskRecord; target: TaskStatus }>
  >({});

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  );

  const handleDragEnd = async (event: DragEndEvent) => {
    const targetStatus = event.over?.id as TaskStatus | undefined;
    const task = event.active.data.current?.task as TaskRecord | undefined;
    if (!targetStatus || !task || task.status === targetStatus) return;
    if (!TASK_BOARD_COLUMNS.includes(targetStatus)) return;

    setOptimisticMoves((prev) => ({
      ...prev,
      [task.id]: { task: { ...task, status: targetStatus }, target: targetStatus },
    }));

    try {
      await onStatusChange(task, targetStatus);
    } finally {
      setOptimisticMoves((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
    }
  };

  return (
    <DndContext sensors={sensors} onDragEnd={(e) => void handleDragEnd(e)}>
      <div className="flex gap-3 overflow-x-auto p-4">
        {TASK_BOARD_COLUMNS.map((status) => {
          const movedOut = new Set<string>();
          const movedIn: TaskRecord[] = [];
          for (const [id, move] of Object.entries(optimisticMoves)) {
            if (move.target === status) {
              movedIn.push(move.task);
            } else {
              movedOut.add(id);
            }
          }
          return (
            <BoardColumn
              key={status}
              scope={scope}
              status={status}
              search={search}
              dueToday={dueToday}
              summary={summary}
              enabled={enabled}
              demoTasks={demoTasks}
              optimisticMovedOut={movedOut}
              optimisticMovedIn={movedIn}
              onOpenTask={onOpenTask}
              onQuickCreate={onQuickCreate}
              onStatusChange={onStatusChange}
            />
          );
        })}
      </div>
    </DndContext>
  );
}
