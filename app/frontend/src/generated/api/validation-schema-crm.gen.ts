// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zMailThread } from './validation-schema-common.gen.ts';

export const zCrmBulkPatchRequest = z.object({
    ids: z.array(z.string()),
    kind: z.string(),
    levelId: z.string().nullish(),
    owner: z.string().nullish(),
    sourceId: z.string().nullish()
});

export const zCrmBulkPatchResponse = z.object({
    updatedCount: z.int()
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
    accounts: z.array(z.string()).nullish(),
    code: z.string(),
    id: z.string(),
    inactive: z.boolean().nullish(),
    integration: z.string().nullish(),
    isPreset: z.boolean(),
    name: z.string(),
    readOnly: z.boolean().nullish(),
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
    byteSize: z.int(),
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
    totalCount: z.int()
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

export const zCrmIdentityKey = z.strictObject({
    channel: z.string(),
    externalValue: z.string(),
    identityScope: z.string().nullish(),
    integrationAccountId: z.string().nullish()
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
    importedCompanies: z.int(),
    importedContacts: z.int(),
    importedLevels: z.int(),
    importedSources: z.int()
});

export const zCrmLinkIdentitiesRequest = z.strictObject({
    add: z.array(zCrmIdentityInput).max(32),
    anchor: zCrmIdentityInput,
    contactId: z.string().nullish(),
    name: z.string(),
    removeIds: z.array(z.string()).max(32)
});

export const zCrmLinkIdentitiesResponse = z.object({
    contactId: z.string()
});

export const zCrmMailParticipant = z.object({
    email: z.string(),
    name: z.string().nullish()
});

export const zCrmMailParticipantsResponse = z.object({
    items: z.array(zCrmMailParticipant),
    nextCursor: z.string().nullish()
});

export const zCrmManualSource = z.strictObject({
    id: z.string().nullish(),
    name: z.string()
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
    hasPendingTask: z.boolean().nullish(),
    id: z.string(),
    identities: z.array(zCrmChannelIdentityDto).optional(),
    isChannelProfile: z.boolean().nullish(),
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

export const zCrmIdentityLookupResponse = z.object({
    exactContactId: z.string().nullish(),
    hasConflict: z.boolean(),
    matches: z.array(zCrmIdentityConflictCandidate),
    record: zCrmRecordDto.nullish()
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

export const zCrmResolveIdentitiesRequest = z.strictObject({
    identities: z.array(zCrmIdentityKey).max(100)
});

export const zCrmResolvedIdentity = z.object({
    contactId: z.string(),
    index: z.int().gte(0),
    name: z.string()
});

export const zCrmResolvedIdentities = z.object({
    matches: z.array(zCrmResolvedIdentity)
});

export const zCrmSaveSourcesRequest = z.strictObject({
    items: z.array(zCrmManualSource),
    previous: z.array(zCrmManualSource)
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
    fileCount: z.int(),
    mailCount: z.int(),
    pendingTaskCount: z.int(),
    recentCommunications: z.array(zCrmCommunicationItemDto),
    recentTasks: z.array(zCrmTaskDto),
    record: zCrmRecordDto
});

export const zCrmTaskListResponse = z.object({
    nextCursor: z.string().nullish(),
    pendingCount: z.int(),
    tasks: z.array(zCrmTaskDto),
    totalCount: z.int()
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
    totalCount: z.int()
});

export const zCrmCreateClassificationBody = zCrmClassificationCreateRequest;

export const zCrmReorderClassificationsBody = zCrmClassificationReorderRequest;

export const zCrmDeleteClassificationPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmUpdateClassificationBody = zCrmClassificationUpdateRequest;

export const zCrmUpdateClassificationPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmAddIdentityBody = zCrmIdentityInput;

export const zCrmAddIdentityPath = z.object({
    id: z.string()
});

export const zCrmRemoveIdentityPath = z.object({
    id: z.string(),
    identityId: z.string()
});

export const zCrmSetPrimaryIdentityPath = z.object({
    id: z.string(),
    identityId: z.string()
});

export const zCrmUploadFileBody = zCrmFileUploadRequest;

export const zCrmDeleteFilePath = z.object({
    id: z.string()
});

export const zCrmDownloadFilePath = z.object({
    id: z.string()
});

export const zCrmLinkIdentitiesBody = zCrmLinkIdentitiesRequest;

export const zCrmLookupIdentityQuery = z.object({
    channel: z.string(),
    value: z.string(),
    identityScope: z.string().optional(),
    integrationAccountId: z.string().optional()
});

export const zCrmResolveIdentitiesBody = zCrmResolveIdentitiesRequest;

export const zCrmImportSnapshotBody = zCrmImportSnapshotRequest;

export const zCrmMailParticipantsQuery = z.object({
    q: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.int().optional()
});

export const zCrmListAddressMailQuery = z.object({
    email: z.string(),
    threadId: z.uuid(),
    cursor: z.string().optional(),
    limit: z.int().optional()
});

export const zCrmCreateRecordBody = zCrmRecordCreateRequest;

export const zCrmBulkPatchBody = zCrmBulkPatchRequest;

export const zCrmDeleteRecordPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmGetDetailPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmPatchRecordBody = zCrmRecordPatchRequest;

export const zCrmPatchRecordPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmListFilesPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmListFilesQuery = z.object({
    search: z.string().nullish(),
    channel: z.string().nullish(),
    fileType: z.string().nullish()
});

export const zCrmListContactMailPath = z.object({
    kind: z.string(),
    id: z.string()
});

export const zCrmListContactMailQuery = z.object({
    accountId: z.string().nullish(),
    search: z.string().nullish(),
    cursor: z.string().nullish(),
    limit: z.int().nullish()
});

export const zCrmSearchRecordsQuery = z.object({
    q: z.string()
});

export const zCrmSaveSourcesBody = zCrmSaveSourcesRequest;

export const zCrmListTasksQuery = z.object({
    contactId: z.string().nullish(),
    companyId: z.string().nullish(),
    status: z.string().nullish(),
    cursor: z.string().nullish(),
    limit: z.int().nullish()
});

export const zCrmCreateTaskBody = zCrmTaskCreateRequest;

export const zCrmDeleteTaskPath = z.object({
    id: z.string()
});

export const zCrmPatchTaskBody = zCrmTaskPatchRequest;

export const zCrmPatchTaskPath = z.object({
    id: z.string()
});
