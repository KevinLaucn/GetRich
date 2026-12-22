import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  cachePolicies,
  queryKeys,
} from '@/lib/query-client';
import {
  addTaskLink,
  addTaskNote,
  batchLookupTaskLinks,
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
  type TaskLinkEntityType,
  type TaskRecord,
  type TasksListParams,
  type TaskStatus,
  type UpdateTaskRequest,
  type UpdateTaskStatusRequest,
  type UpsertTaskReminderInput,
} from '@/services/tasks';

export function invalidateAllTaskQueries(taskId?: string): void {
  void appQueryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
  broadcastQueryInvalidation(queryKeys.tasks.all);
  if (taskId) {
    void appQueryClient.invalidateQueries({
      queryKey: ['tasks', 'detail'],
      predicate: (query) => query.queryKey[3] === taskId,
    });
  }
}

export function useTaskSummary(scope: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.tasks.summary(scope),
    queryFn: () => getTasksSummary(),
    enabled,
    staleTime: cachePolicies.mailList.staleTime,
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
  const queryKey = queryKeys.tasks.list(scope, JSON.stringify(filters), search);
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
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useTaskBoardColumn(
  scope: string,
  status: TaskStatus,
  search: string,
  enabled: boolean,
  dueToday = false,
) {
  const queryKey = queryKeys.tasks.board(scope, JSON.stringify({ status, dueToday }), search);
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
    staleTime: cachePolicies.mailList.staleTime,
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
    staleTime: cachePolicies.mailList.staleTime,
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
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useBatchLinkedTasks(
  scope: string,
  entityType: TaskLinkEntityType,
  entityRefs: string[],
  sourceAccountRef: string | undefined,
  enabled: boolean,
) {
  const sortedRefs = Array.from(new Set(entityRefs.filter(Boolean))).sort();
  const refsKey = `${sourceAccountRef ?? ''}:${sortedRefs.join(',')}`;
  return useQuery({
    queryKey: queryKeys.tasks.related(scope, entityType, refsKey),
    queryFn: () =>
      batchLookupTaskLinks({
        entityType,
        entityRefs: sortedRefs,
        sourceAccountRef,
      }),
    enabled: enabled && sortedRefs.length > 0,
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useTaskMutations() {
  const createMutation = useMutation({
    mutationFn: (body: CreateTaskRequest) => createTask(body),
    onSuccess: (created) => {
      invalidateAllTaskQueries(created.id);
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ taskId, body }: { taskId: string; body: UpdateTaskRequest }) =>
      updateTask(taskId, body),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
  });

  const statusMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: UpdateTaskStatusRequest;
    }) => updateTaskStatus(taskId, body),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
  });

  const noteMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: AddTaskNoteRequest;
    }) => addTaskNote(taskId, body),
    onSuccess: (_, vars) => {
      invalidateAllTaskQueries(vars.taskId);
    },
  });

  const addLinkMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: CreateTaskLinkInput;
    }) => addTaskLink(taskId, body),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
  });

  const removeLinkMutation = useMutation({
    mutationFn: ({ taskId, linkId }: { taskId: string; linkId: string }) =>
      removeTaskLink(taskId, linkId),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
  });

  const upsertReminderMutation = useMutation({
    mutationFn: ({
      taskId,
      body,
    }: {
      taskId: string;
      body: UpsertTaskReminderInput;
    }) => upsertTaskReminder(taskId, body),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
  });

  const deleteReminderMutation = useMutation({
    mutationFn: (taskId: string) => deleteTaskReminder(taskId),
    onSuccess: (updated) => {
      invalidateAllTaskQueries(updated.id);
    },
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

export function patchTaskCacheOptimistically(
  scope: string,
  taskId: string,
  updater: (task: TaskRecord) => TaskRecord,
): void {
  appQueryClient.setQueryData<TaskRecord>(
    queryKeys.tasks.detail(scope, taskId),
    (prev) => (prev ? updater(prev) : prev),
  );
}
