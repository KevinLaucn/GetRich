import { useDateTimeState } from '@/lib/datetime';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import {
  cachePolicies,
  queryKeys,
} from '@/lib/query-client';
import {
  addTaskLink,
  addTaskNote,
  createTask,
  deleteTaskReminder,
  getTaskDetail,
  getTasksSummary,
  listTaskActivities,
  listTasks,
  removeTaskLink,
  updateTask,
  updateTaskStatus,
  upsertTaskReminder,
  type AddTaskNoteRequest,
  type CreateTaskLinkInput,
  type CreateTaskRequest,
  type TasksListParams,
  type TaskStatus,
  type UpdateTaskRequest,
  type UpdateTaskStatusRequest,
  type UpsertTaskReminderInput,
} from '@/services/tasks';

// Keep date-sensitive server snapshots on the device calendar used by the API.
function useTaskCalendarKey(enabled: boolean) {
  const { nowMs } = useDateTimeState();
  if (!enabled) return undefined;
  const now = new Date(nowMs);
  const offset = now.getTimezoneOffset();
  return [now.setHours(0, 0, 0, 0), offset] as const;
}

export function useTaskSummary(scope: string, enabled: boolean) {
  const day = useTaskCalendarKey(enabled);
  return useQuery({
    queryKey: [...queryKeys.tasks.summary(scope), day],
    queryFn: () => getTasksSummary(),
    enabled,
    staleTime: cachePolicies.tasks.staleTime,
  });
}

// Only the text can differ: never use old rows from a different login,
// status filter, or board column as temporary search results.
function sameTaskSearchView(current: readonly string[], previous?: readonly unknown[]): boolean {
  return previous?.length === current.length &&
    current.slice(0, -1).every((part, index) => previous[index] === part);
}

export function useTaskList(
  scope: string,
  params: TasksListParams,
  enabled: boolean,
) {
  const { search, ...filters } = params;
  const day = useTaskCalendarKey(enabled && Boolean(filters.dueToday || filters.overdue));
  const queryKey = queryKeys.tasks.list(scope, JSON.stringify({ ...filters, day }), search);
  return useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listTasks({
        ...params,
        cursor: pageParam,
        limit: params.limit ?? 30,
      }, signal),
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextCursor ?? undefined) : undefined,
    enabled,
    placeholderData: (data, previous) => sameTaskSearchView(queryKey, previous?.queryKey) ? data : undefined,
    staleTime: cachePolicies.tasks.staleTime,
  });
}

export function useTaskBoardColumn(
  scope: string,
  status: TaskStatus,
  search: string,
  enabled: boolean,
  dueToday = false,
) {
  const day = useTaskCalendarKey(enabled && dueToday);
  const queryKey = queryKeys.tasks.board(scope, JSON.stringify({ status, dueToday, day }), search);
  return useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listTasks({
        status,
        search: search || undefined,
        dueToday: dueToday ? true : undefined,
        cursor: pageParam,
        limit: 20,
      }, signal),
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextCursor ?? undefined) : undefined,
    enabled,
    placeholderData: (data, previous) => sameTaskSearchView(queryKey, previous?.queryKey) ? data : undefined,
    staleTime: cachePolicies.tasks.staleTime,
  });
}

export function useTaskDetail(
  scope: string,
  taskId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.tasks.detail(scope, taskId ?? ''),
    queryFn: () => getTaskDetail(taskId!),
    enabled: enabled && Boolean(taskId),
    staleTime: cachePolicies.tasks.staleTime,
  });
}

export function useTaskActivities(
  scope: string,
  taskId: string | null,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.tasks.activities(scope, taskId ?? ''),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listTaskActivities(taskId!, pageParam, 25),
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextCursor ?? undefined) : undefined,
    enabled: enabled && Boolean(taskId),
    staleTime: cachePolicies.tasks.staleTime,
  });
}

export function useTaskMutations() {
  const createMutation = useMutation({
    mutationFn: (body: CreateTaskRequest) => createTask(body),
  });

  const updateMutation = useMutation({
    mutationFn: ({ taskId, body }: { taskId: string; body: UpdateTaskRequest }) =>
      updateTask(taskId, body),
  });

  const statusMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: UpdateTaskStatusRequest;
    }) => updateTaskStatus(taskId, body),
  });

  const noteMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: AddTaskNoteRequest;
    }) => addTaskNote(taskId, body),
  });

  const addLinkMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: CreateTaskLinkInput;
    }) => addTaskLink(taskId, body),
  });

  const removeLinkMutation = useMutation({
    mutationFn: ({ taskId, linkId }: { taskId: string; linkId: string }) =>
      removeTaskLink(taskId, linkId),
  });

  const upsertReminderMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: UpsertTaskReminderInput;
    }) => upsertTaskReminder(taskId, body),
  });

  const deleteReminderMutation = useMutation({
    mutationFn: (taskId: string) => deleteTaskReminder(taskId),
  });

  return {
    createMutation,
    updateMutation,
    statusMutation,
    noteMutation,
    addLinkMutation,
    removeLinkMutation,
    upsertReminderMutation,
    deleteReminderMutation,
  };
}
