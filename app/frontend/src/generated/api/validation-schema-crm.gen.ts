// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zEmptyObject, zMailThread } from './validation-schema-common.gen.ts';

export const zCrmBulkPatchRequest = z.object({
    ids: z.array(z.string()),
    kind: z.string(),
    levelId: z.string().nullish(),
    owner: z.string().nullish(),
    sourceId: z.string().nullish()
});

export const zCrmBulkPatchResponse = z.object({
    updatedCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zCrmChannelIdentityDto = z.object({
    channel: z.string(),
    contactId: z.string(),
    createdAt: z.string(),
    displayName: z.string().nullish(),
    externalValue: z.string(),
    id: z.string(),
    identityScope: z.string(),
    integrationAccountId: z.string(),
    isPrimary: z.boolean(),
    linkSource: z.string(),
    updatedAt: z.string()
});

export const zCrmClassificationCreateRequest = z.object({
    kind: z.string(),
    name: z.string()
});

export const zCrmClassificationDto = z.object({
    code: z.string(),
    id: z.string(),
    isPreset: z.boolean(),
    name: z.string(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zCrmClassificationReorderRequest = z.object({
    ids: z.array(z.string()),
    kind: z.string()
});

export const zCrmClassificationUpdateRequest = z.object({
    name: z.string().nullish(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zCrmCommunicationItemDto = z.object({
    accountId: z.string().nullish(),
    channel: z.string(),
    direction: z.string().nullish(),
    id: z.string(),
    occurredAt: z.string(),
    snippet: z.string().nullish(),
    subjectOrTitle: z.string(),
    targetId: z.string(),
    targetType: z.string()
});

export const zCrmFileDto = z.object({
    accountId: z.string().nullish(),
    byteSize: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    companyId: z.string().nullish(),
    contactId: z.string().nullish(),
    createdAt: z.string(),
    downloadUrl: z.string(),
    filename: z.string(),
    id: z.string(),
    messageId: z.string().nullish(),
    mimeType: z.string(),
    previewSupported: z.boolean(),
    sourceChannel: z.string(),
    sourceRef: z.string().nullish(),
    threadId: z.string().nullish()
});

export const zCrmFileListResponse = z.object({
    files: z.array(zCrmFileDto),
    totalCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zCrmFileUploadRequest = z.object({
    companyId: z.string().nullish(),
    contactId: z.string().nullish(),
    contentBase64: z.string(),
    filename: z.string(),
    mimeType: z.string()
});

export const zCrmIdentityConflictCandidate = z.object({
    company: z.string().nullish(),
    contactId: z.string(),
    name: z.string(),
    primaryContact: z.string().nullish()
});

export const zCrmIdentityAddResponse = z.object({
    conflicts: z.array(zCrmIdentityConflictCandidate),
    identity: zCrmChannelIdentityDto
});

export const zCrmIdentityInput = z.object({
    channel: z.string(),
    displayName: z.string().nullish(),
    externalValue: z.string(),
    identityScope: z.string().nullish(),
    integrationAccountId: z.string().nullish(),
    isPrimary: z.boolean().nullish(),
    linkSource: z.string().nullish()
});

export const zCrmIdentityLookupResponse = z.object({
    exactContactId: z.string().nullish(),
    hasConflict: z.boolean(),
    matches: z.array(zCrmIdentityConflictCandidate)
});

export const zCrmImportClassificationItem = z.object({
    id: z.string(),
    name: z.string()
});

export const zCrmImportRecordItem = z.object({
    companyId: z.string().nullish(),
    contact: z.string().nullish(),
    id: z.string(),
    levelId: z.string().nullish(),
    name: z.string(),
    note: z.string().nullish(),
    owner: z.string().nullish(),
    sourceId: z.string().nullish(),
    status: z.string().nullish(),
    type: z.string()
});

export const zCrmImportSnapshotRequest = z.object({
    companies: z.array(zCrmImportRecordItem).optional(),
    contacts: z.array(zCrmImportRecordItem).optional(),
    levels: z.array(zCrmImportClassificationItem).optional(),
    sources: z.array(zCrmImportClassificationItem).optional()
});

export const zCrmImportSnapshotResponse = z.object({
    importedCompanies: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    importedContacts: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    importedLevels: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    importedSources: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zCrmRecordCreateRequest = z.object({
    companyId: z.string().nullish(),
    contact: z.string().nullish(),
    identities: z.array(zCrmIdentityInput).nullish(),
    levelId: z.string().nullish(),
    name: z.string(),
    note: z.string().nullish(),
    owner: z.string().nullish(),
    regionLabel: z.string().nullish(),
    sourceId: z.string().nullish(),
    starred: z.boolean().nullish(),
    status: z.string().nullish(),
    type: z.string()
});

export const zCrmRecordDto = z.object({
    company: z.string().nullish(),
    companyId: z.string().nullish(),
    contact: z.string().nullish(),
    contactCount: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    createdAt: z.string(),
    externalRef: z.string().nullish(),
    id: z.string(),
    identities: z.array(zCrmChannelIdentityDto).optional(),
    lastContactAt: z.string().nullish(),
    level: z.string().nullish(),
    levelId: z.string().nullish(),
    name: z.string(),
    note: z.string().nullish(),
    orderCount: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    owner: z.string().nullish(),
    regionLabel: z.string().nullish(),
    salesAmount: z.string().nullish(),
    salesCurrency: z.string().nullish(),
    sourceId: z.string().nullish(),
    sourceName: z.string().nullish(),
    starred: z.boolean(),
    status: z.string(),
    type: z.string(),
    updatedAt: z.string()
});

export const zCrmRecordPatchRequest = z.object({
    companyId: z.string().nullish(),
    contact: z.string().nullish(),
    expectedUpdatedAt: z.string().nullish(),
    levelId: z.string().nullish(),
    name: z.string().nullish(),
    note: z.string().nullish(),
    owner: z.string().nullish(),
    regionLabel: z.string().nullish(),
    sourceId: z.string().nullish(),
    starred: z.boolean().nullish(),
    status: z.string().nullish()
});

export const zCrmSearchHit = z.object({
    id: z.string(),
    name: z.string(),
    type: z.string()
});

export const zCrmSearchResponse = z.object({
    items: z.array(zCrmSearchHit)
});

export const zCrmSnapshotResponse = z.object({
    companies: z.array(zCrmRecordDto),
    contacts: z.array(zCrmRecordDto),
    levels: z.array(zCrmClassificationDto),
    sources: z.array(zCrmClassificationDto)
});

export const zCrmTaskCreateRequest = z.object({
    assignee: z.string().nullish(),
    companyId: z.string().nullish(),
    contactId: z.string().nullish(),
    description: z.string().nullish(),
    dueAt: z.string().nullish(),
    targetId: z.string().nullish(),
    targetType: z.string().nullish(),
    title: z.string()
});

export const zCrmTaskDto = z.object({
    assignee: z.string().nullish(),
    companyId: z.string().nullish(),
    completedAt: z.string().nullish(),
    contactId: z.string().nullish(),
    createdAt: z.string(),
    description: z.string().nullish(),
    dueAt: z.string().nullish(),
    id: z.string(),
    targetId: z.string().nullish(),
    targetType: z.string().nullish(),
    title: z.string(),
    updatedAt: z.string()
});

export const zCrmContactDetailResponse = z.object({
    companyContacts: z.array(zCrmRecordDto),
    fileCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    mailCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    pendingTaskCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    recentCommunications: z.array(zCrmCommunicationItemDto),
    recentTasks: z.array(zCrmTaskDto),
    record: zCrmRecordDto
});

export const zCrmTaskListResponse = z.object({
    nextCursor: z.string().nullish(),
    pendingCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    tasks: z.array(zCrmTaskDto),
    totalCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zCrmTaskPatchRequest = z.object({
    assignee: z.string().nullish(),
    completed: z.boolean().nullish(),
    description: z.string().nullish(),
    dueAt: z.string().nullish(),
    title: z.string().nullish()
});

export const zCrmMailThreadItem = z.object({
    accountId: z.string(),
    thread: zMailThread
});

export const zCrmMailListResponse = z.object({
    nextCursor: z.string().nullish(),
    threads: z.array(zCrmMailThreadItem),
    totalCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zCrmCreateClassificationBody = zCrmClassificationCreateRequest;

export const zCrmCreateClassificationResponse = zCrmClassificationDto;

export const zCrmReorderClassificationsBody = zCrmClassificationReorderRequest;

export const zCrmReorderClassificationsResponse = zEmptyObject;

export const zCrmDeleteClassificationResponse = zEmptyObject;

export const zCrmUpdateClassificationBody = zCrmClassificationUpdateRequest;

export const zCrmUpdateClassificationResponse = zCrmClassificationDto;

export const zCrmAddIdentityBody = zCrmIdentityInput;

export const zCrmAddIdentityResponse = zCrmIdentityAddResponse;

export const zCrmRemoveIdentityResponse = zEmptyObject;

export const zCrmSetPrimaryIdentityResponse = zEmptyObject;

export const zCrmUploadFileBody = zCrmFileUploadRequest;

export const zCrmUploadFileResponse = zCrmFileDto;

export const zCrmDeleteFileResponse = zEmptyObject;

export const zCrmLookupIdentityResponse = zCrmIdentityLookupResponse;

export const zCrmImportSnapshotBody = zCrmImportSnapshotRequest;

export const zCrmImportSnapshotResponse2 = zCrmImportSnapshotResponse;

export const zCrmCreateRecordBody = zCrmRecordCreateRequest;

export const zCrmCreateRecordResponse = zCrmRecordDto;

export const zCrmBulkPatchBody = zCrmBulkPatchRequest;

export const zCrmBulkPatchResponse2 = zCrmBulkPatchResponse;

export const zCrmDeleteRecordResponse = zEmptyObject;

export const zCrmGetDetailResponse = zCrmContactDetailResponse;

export const zCrmPatchRecordBody = zCrmRecordPatchRequest;

export const zCrmPatchRecordResponse = zCrmRecordDto;

export const zCrmListFilesResponse = zCrmFileListResponse;

export const zCrmListContactMailResponse = zCrmMailListResponse;

export const zCrmSearchRecordsResponse = zCrmSearchResponse;

export const zCrmGetSnapshotResponse = zCrmSnapshotResponse;

export const zCrmListTasksResponse = zCrmTaskListResponse;

export const zCrmCreateTaskBody = zCrmTaskCreateRequest;

export const zCrmCreateTaskResponse = zCrmTaskDto;

export const zCrmDeleteTaskResponse = zEmptyObject;

export const zCrmPatchTaskBody = zCrmTaskPatchRequest;

export const zCrmPatchTaskResponse = zCrmTaskDto;
