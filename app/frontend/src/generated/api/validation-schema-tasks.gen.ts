// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zTaskActionType = z.enum([
    'reply_mail',
    'continue_chat',
    'check_order',
    'internal'
]);

export const zTaskActivityType = z.enum([
    'task_created',
    'task_updated',
    'status_changed',
    'assignee_changed',
    'due_changed',
    'priority_changed',
    'linked',
    'unlinked',
    'note_added',
    'completed',
    'reopened',
    'cancelled',
    'reminder_changed',
    'reply_sent'
]);

export const zAddTaskNoteRequest = z.object({
    activityType: zTaskActivityType.nullish(),
    content: z.string()
});

export const zTaskActivityRecord = z.object({
    activityType: zTaskActivityType,
    actorSubject: z.string(),
    createdAt: z.iso.datetime(),
    id: z.uuid(),
    summary: z.string(),
    taskId: z.uuid()
});

export const zTaskActivityListResponse = z.object({
    hasMore: z.boolean(),
    items: z.array(zTaskActivityRecord),
    nextCursor: z.string().nullish()
});

export const zTaskLinkEntityType = z.enum([
    'customer',
    'contact',
    'mail_thread',
    'mail_message',
    'chat_conversation',
    'order'
]);

export const zBatchTaskLinksLookupRequest = z.object({
    entityRefs: z.array(z.string()),
    entityType: zTaskLinkEntityType,
    sourceAccountRef: z.string().nullish()
});

export const zCreateTaskLinkInput = z.object({
    entityRef: z.string(),
    entityType: zTaskLinkEntityType,
    label: z.string().nullish(),
    sourceAccountRef: z.string().nullish(),
    subtitle: z.string().nullish()
});

export const zTaskLinkRecord = z.object({
    createdAt: z.iso.datetime(),
    entityRef: z.string(),
    entityType: zTaskLinkEntityType,
    id: z.uuid(),
    label: z.string().nullish(),
    sourceAccountRef: z.string(),
    subtitle: z.string().nullish()
});

export const zTaskOriginType = z.enum([
    'manual',
    'mail',
    'chat',
    'customer',
    'order',
    'routine'
]);

export const zTaskPriority = z.enum([
    'low',
    'normal',
    'high',
    'urgent'
]);

export const zTaskReminderPreset = z.enum([
    'none',
    'at_due',
    'before10m',
    'before30m',
    'before1h',
    'before1d',
    'custom'
]);

export const zTaskReminderStatus = z.enum([
    'scheduled',
    'triggered',
    'cancelled'
]);

export const zTaskReminderRecord = z.object({
    backgroundJobId: z.uuid().nullish(),
    id: z.uuid(),
    preset: zTaskReminderPreset,
    recipientSubject: z.string(),
    remindAt: z.iso.datetime(),
    revision: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    status: zTaskReminderStatus,
    triggeredAt: z.iso.datetime().nullish(),
    updatedAt: z.iso.datetime()
});

export const zTaskStatus = z.enum([
    'not_started',
    'in_progress',
    'waiting',
    'completed',
    'cancelled'
]);

export const zLinkedTaskSummaryItem = z.object({
    entityRef: z.string(),
    openCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    primaryTaskId: z.uuid().nullish(),
    primaryTaskStatus: zTaskStatus.nullish(),
    primaryTaskTitle: z.string().nullish(),
    totalCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zBatchTaskLinksLookupResponse = z.object({
    items: z.array(zLinkedTaskSummaryItem)
});

export const zTaskRecord = z.object({
    actionType: zTaskActionType,
    assignee: z.string().nullish(),
    cancelledAt: z.iso.datetime().nullish(),
    completedAt: z.iso.datetime().nullish(),
    createdAt: z.iso.datetime(),
    createdBy: z.string(),
    customerLabel: z.string().nullish(),
    description: z.string().nullish(),
    dueAt: z.iso.datetime().nullish(),
    dueHasTime: z.boolean(),
    id: z.uuid(),
    links: z.array(zTaskLinkRecord),
    orderRef: z.string().nullish(),
    originType: zTaskOriginType,
    priority: zTaskPriority,
    reminder: zTaskReminderRecord.nullish(),
    status: zTaskStatus,
    title: z.string(),
    updatedAt: z.iso.datetime(),
    version: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    workspaceId: z.uuid()
});

export const zTaskListResponse = z.object({
    hasMore: z.boolean(),
    items: z.array(zTaskRecord),
    nextCursor: z.string().nullish()
});

export const zTaskSummaryResponse = z.object({
    cancelledCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    completedCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    dueTodayCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    homeTasks: z.array(zTaskRecord),
    inProgressCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    notStartedCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    openCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    overdueCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    total: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    waitingCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zUpdateTaskStatusRequest = z.object({
    expectedVersion: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    reason: z.string().nullish(),
    status: zTaskStatus
});

export const zUpsertTaskReminderInput = z.object({
    preset: zTaskReminderPreset,
    recipientSubject: z.string().nullish(),
    remindAt: z.iso.datetime().nullish()
});

export const zCreateTaskRequest = z.object({
    actionType: zTaskActionType.nullish(),
    assignee: z.string().nullish(),
    customerLabel: z.string().nullish(),
    description: z.string().nullish(),
    dueAt: z.iso.datetime().nullish(),
    dueHasTime: z.boolean().nullish(),
    idempotencyKey: z.string().nullish(),
    links: z.array(zCreateTaskLinkInput).optional(),
    orderRef: z.string().nullish(),
    originType: zTaskOriginType.nullish(),
    priority: zTaskPriority.nullish(),
    reminder: zUpsertTaskReminderInput.nullish(),
    status: zTaskStatus.nullish(),
    title: z.string()
});

export const zUpdateTaskRequest = z.object({
    actionType: zTaskActionType.nullish(),
    assignee: z.string().nullish(),
    customerLabel: z.string().nullish(),
    description: z.string().nullish(),
    dueAt: z.iso.datetime().nullish(),
    dueHasTime: z.boolean().nullish(),
    expectedVersion: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    orderRef: z.string().nullish(),
    priority: zTaskPriority.nullish(),
    reminder: zUpsertTaskReminderInput.nullish(),
    status: zTaskStatus.nullish(),
    title: z.string().nullish()
});

export const zTasksListResponse = zTaskListResponse;

export const zTasksCreateBody = zCreateTaskRequest;

export const zTasksCreateResponse = zTaskRecord;

export const zTasksBatchLookupLinksBody = zBatchTaskLinksLookupRequest;

export const zTasksBatchLookupLinksResponse = zBatchTaskLinksLookupResponse;

export const zTasksSummaryResponse = zTaskSummaryResponse;

export const zTasksGetResponse = zTaskRecord;

export const zTasksUpdateBody = zUpdateTaskRequest;

export const zTasksUpdateResponse = zTaskRecord;

export const zTasksListActivitiesResponse = zTaskActivityListResponse;

export const zTasksAddLinkBody = zCreateTaskLinkInput;

export const zTasksAddLinkResponse = zTaskRecord;

export const zTasksRemoveLinkResponse = zTaskRecord;

export const zTasksAddNoteBody = zAddTaskNoteRequest;

export const zTasksAddNoteResponse = zTaskActivityRecord;

export const zTasksDeleteReminderResponse = zTaskRecord;

export const zTasksUpsertReminderBody = zUpsertTaskReminderInput;

export const zTasksUpsertReminderResponse = zTaskRecord;

export const zTasksUpdateStatusBody = zUpdateTaskStatusRequest;

export const zTasksUpdateStatusResponse = zTaskRecord;
