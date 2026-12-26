import {
  getMemoryCacheScope,
} from '@/lib/query-client';
import type {
  AddTaskNoteRequest,
  BatchTaskLinksLookupRequest,
  BatchTaskLinksLookupResponse,
  CreateTaskLinkInput,
  CreateTaskRequest,
  TaskActionType,
  TaskActivityListResponse,
  TaskActivityRecord,
  TaskLinkEntityType,
  TaskListResponse,
  TaskOriginType,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  TaskSummaryResponse,
  UpdateTaskRequest,
  UpdateTaskStatusRequest,
  UpsertTaskReminderInput,
} from '@/generated/api';
import { requestAccountOperation } from './http-client';
import { invalidateTaskQueries } from '@/lib/task-cache';

export type {
  AddTaskNoteRequest,
  BatchTaskLinksLookupRequest,
  BatchTaskLinksLookupResponse,
  CreateTaskLinkInput,
  CreateTaskRequest,
  TaskActionType,
  TaskActivityListResponse,
  TaskActivityRecord,
  TaskLinkEntityType,
  TaskListResponse,
  TaskOriginType,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  TaskSummaryResponse,
  UpdateTaskRequest,
  UpdateTaskStatusRequest,
  UpsertTaskReminderInput,
};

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

export interface TasksListParams {
  search?: string;
  status?: TaskStatus;
  openOnly?: boolean;
  dueToday?: boolean;
  overdue?: boolean;
  assignee?: string;
  priority?: TaskPriority;
  originType?: TaskOriginType;
  customerRef?: string;
  mailThreadRef?: string;
  chatConversationRef?: string;
  cursor?: string;
  limit?: number;
  tzOffsetMinutes?: number;
}

export function currentTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export async function listTasks(
  params: TasksListParams = {},
  signal?: AbortSignal,
): Promise<TaskListResponse> {
  signal?.throwIfAborted();
  const result = await requestAccountOperation('tasksList', {
    signal,
    query: {
      ...params,
      tzOffsetMinutes: params.tzOffsetMinutes ?? currentTzOffsetMinutes(),
    },
  });
  // Native IPC may complete after the browser observer has dropped the query.
  signal?.throwIfAborted();
  return result;
}

export async function getTasksSummary(
  tzOffsetMinutes = currentTzOffsetMinutes(),
): Promise<TaskSummaryResponse> {
  return requestAccountOperation('tasksSummary', {
    query: { tzOffsetMinutes },
  });
}

export async function getTaskDetail(taskId: string): Promise<TaskRecord> {
  return requestAccountOperation('tasksGet', {
    path: { taskId },
  });
}

async function mutateTask<T>(request: () => Promise<T>): Promise<T> {
  const scope = getMemoryCacheScope();
  const result = await request();
  invalidateTaskQueries(scope);
  return result;
}

export async function createTask(body: CreateTaskRequest): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksCreate', { body }));
}

export async function updateTask(taskId: string, body: UpdateTaskRequest): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksUpdate', {
    path: { taskId },
    body,
  }));
}

export async function updateTaskStatus(
  taskId: string,
  body: UpdateTaskStatusRequest,
): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksUpdateStatus', {
    path: { taskId },
    body,
  }));
}

export async function addTaskNote(
  taskId: string,
  body: AddTaskNoteRequest,
): Promise<TaskActivityRecord> {
  return mutateTask(() => requestAccountOperation('tasksAddNote', {
    path: { taskId },
    body,
  }));
}

export async function listTaskActivities(
  taskId: string,
  cursor?: string,
  limit = 30,
): Promise<TaskActivityListResponse> {
  return requestAccountOperation('tasksListActivities', {
    path: { taskId },
    query: { cursor, limit },
  });
}

export async function addTaskLink(
  taskId: string,
  body: CreateTaskLinkInput,
): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksAddLink', {
    path: { taskId },
    body,
  }));
}

export async function removeTaskLink(taskId: string, linkId: string): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksRemoveLink', {
    path: { taskId, linkId },
  }));
}

export async function upsertTaskReminder(
  taskId: string,
  body: UpsertTaskReminderInput,
): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksUpsertReminder', {
    path: { taskId },
    body,
  }));
}

export async function deleteTaskReminder(taskId: string): Promise<TaskRecord> {
  return mutateTask(() => requestAccountOperation('tasksDeleteReminder', {
    path: { taskId },
  }));
}

export async function createTaskAndRefresh(
  body: CreateTaskRequest,
): Promise<TaskRecord> {
  const scope = getMemoryCacheScope();
  const created = await createTask(body);
  if (scope !== getMemoryCacheScope()) throw new DOMException('Account context changed', 'AbortError');
  return created;
}

export async function batchLookupTaskLinks(
  body: BatchTaskLinksLookupRequest,
): Promise<BatchTaskLinksLookupResponse> {
  return requestAccountOperation('tasksBatchLookupLinks', { body });
}
