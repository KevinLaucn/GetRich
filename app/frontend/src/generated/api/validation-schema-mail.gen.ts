// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zEmptyObject, zMailContact, zMailThread, zMailTrackingState, zMailTranslationProvider } from './validation-schema-common.gen.ts';
import { zMailAccountsResponse } from './validation-schema-core.gen.ts';

export const zBaseThread = z.object({
    id: z.string(),
    starred: z.boolean(),
    subject: z.string(),
    unread: z.boolean()
});

export const zDraftVersion = z.object({
    readOnly: z.boolean(),
    revision: z.string()
});

export const zMailAccountHealthSummary = z.object({
    accountId: z.string(),
    address: z.string(),
    connected: z.boolean(),
    disconnectedAt: z.string().nullish(),
    lastCompletedAt: z.string().nullish(),
    lastFullAt: z.string().nullish(),
    lastRepairAt: z.string().nullish(),
    lastSyncedAt: z.string().nullish(),
    localMessageCount: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    nextAt: z.string().nullish(),
    provider: z.string(),
    syncAttempts: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    syncError: z.string().nullish(),
    syncState: z.string()
});

export const zMailArchivedResponse = z.object({
    archived: z.boolean()
});

export const zMailAttachmentMeta = z.object({
    assetRef: z.string().nullish(),
    authGeneration: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    byteSize: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    contentType: z.string(),
    filename: z.string(),
    id: z.string(),
    sourceRevision: z.string().nullish()
});

export const zDraftContent = z.object({
    bcc: z.array(zMailContact),
    cc: z.array(zMailContact),
    fromEmail: z.string().nullish(),
    subject: z.string(),
    text: z.string(),
    to: z.array(zMailContact)
});

export const zMailContactPictureResponse = z.object({
    source: z.string().nullish(),
    url: z.string().nullish()
});

export const zMailConversationLinkSource = z.enum([
    'automatic_reply',
    'manual',
    'message_reference'
]);

export const zMailConversationMergeRequest = z.object({
    account: z.string(),
    preferredConversationId: z.string().nullish(),
    targets: z.array(z.string())
});

export const zMailConversationRenameRequest = z.object({
    account: z.string(),
    conversationId: z.string(),
    customSubject: z.string().nullish()
});

export const zMailConversationSearchItem = z.object({
    conversationId: z.string().nullish(),
    isMerged: z.boolean(),
    lastActivityAt: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    participants: z.array(zMailContact),
    providerThreadId: z.string(),
    snippet: z.string().nullish(),
    subject: z.string().nullish(),
    targetId: z.string(),
    threadId: z.string()
});

export const zMailConversationSearchResponse = z.object({
    items: z.array(zMailConversationSearchItem)
});

export const zMailConversationSplitRequest = z.object({
    account: z.string(),
    conversationId: z.string()
});

export const zMailConversationSplitResponse = z.object({
    conversationId: z.string(),
    dissolved: z.boolean()
});

export const zMailConversationThreadInfo = z.object({
    lastActivityAt: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    linkSource: zMailConversationLinkSource.nullish(),
    linkedAt: z.string().nullish(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    providerThreadId: z.string(),
    subject: z.string().nullish(),
    threadId: z.string()
});

export const zMailConversationMeta = z.object({
    conversationId: z.string().nullish(),
    customSubject: z.string().nullish(),
    isMerged: z.boolean(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    pendingLinkCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    providerThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    threads: z.array(zMailConversationThreadInfo)
});

export const zMailConversationUnlinkRequest = z.object({
    account: z.string(),
    conversationId: z.string(),
    threadId: z.string()
});

export const zMailConversationUnlinkResponse = z.object({
    conversationId: z.string(),
    dissolved: z.boolean(),
    remainingThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zMailDisconnectRequest = z.object({
    confirmEmail: z.string()
});

export const zMailDisconnectedResponse = z.object({
    disconnected: z.boolean()
});

export const zMailDraftAttachmentDeleteResponse = z.object({
    deleted: z.boolean()
});

export const zMailDraftDiscard = z.object({
    id: z.string(),
    revision: z.string()
});

export const zMailDraftDiscarded = z.object({
    discarded: z.boolean()
});

export const zMailDraftWrite = z.object({
    content: zDraftContent,
    id: z.string().nullish(),
    localId: z.string(),
    replyMessage: z.string().nullish(),
    revision: z.string().nullish(),
    thread: z.string().nullish()
});

export const zMailHealthState = z.enum([
    'connected',
    'reauthorize',
    'unknown'
]);

export const zMailConnectionCheckResponse = z.object({
    checkedAt: z.string(),
    state: zMailHealthState
});

export const zMailConnectionDetailsResponse = z.object({
    checkedAt: z.string(),
    createdAt: z.string().nullish(),
    scopes: z.array(z.string()).nullish(),
    state: zMailHealthState,
    updatedAt: z.string().nullish()
});

export const zMailConnectionTestResponse = z.object({
    checkedAt: z.string(),
    readable: z.boolean(),
    state: zMailHealthState
});

export const zMailInlineAssetRef = z.object({
    assetRef: z.string(),
    authGeneration: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    cid: z.string(),
    sourceRevision: z.string()
});

export const zDesktopMailSyncItem = z.object({
    attachments: z.array(zMailAttachmentMeta),
    bcc: z.array(zMailContact),
    body: z.string().nullish(),
    bodyMissing: z.boolean(),
    cacheMessageId: z.string(),
    cc: z.array(zMailContact),
    conversationId: z.string().nullish(),
    customSubject: z.string().nullish(),
    deletedAt: z.string().nullish(),
    files: z.array(z.string()),
    folders: z.array(z.string()),
    from: z.array(zMailContact),
    inlineAssetRefs: z.array(zMailInlineAssetRef).nullish(),
    inlineIds: z.array(z.string()),
    messageId: z.string(),
    replyTo: z.array(zMailContact),
    snippet: z.string(),
    starred: z.boolean(),
    subject: z.string(),
    threadId: z.string(),
    threadLastActivityAt: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    threadSubject: z.string(),
    timestamp: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    to: z.array(zMailContact),
    truncated: z.boolean(),
    unread: z.boolean()
});

export const zDesktopMailSyncResponse = z.object({
    archiveReady: z.boolean(),
    hasMore: z.boolean(),
    items: z.array(zDesktopMailSyncItem),
    nextCursorId: z.string().nullish(),
    nextCursorTs: z.string().nullish(),
    serverTime: z.string()
});

export const zMailInlineImageResponse = z.object({
    url: z.string()
});

export const zMailMutationState = z.enum([
    'pending',
    'succeeded',
    'failed'
]);

export const zMailMutationStatusResponse = z.object({
    errorCode: z.string().nullish(),
    state: zMailMutationState
});

export const zMailNotificationHealthSummary = z.object({
    activeSubscriptions: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    failedJobs7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    foregroundAcknowledged7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    oldestDueAt: z.string().nullish(),
    processedWithoutDelivery7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    pushServiceAccepted7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    queued: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zMailPreviewItem = z.object({
    id: z.string(),
    sender: z.string(),
    senderEmail: z.string(),
    snippet: z.string(),
    subject: z.string(),
    threadId: z.string().nullish(),
    timestamp: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zMailNotificationPreviewResponse = z.object({
    messages: z.array(zMailPreviewItem)
});

export const zMailSendAsProfile = z.object({
    displayName: z.string().nullish(),
    email: z.string(),
    isDefault: z.boolean().optional(),
    isPrimary: z.boolean().optional(),
    replyTo: z.string().nullish(),
    signature: z.string().nullish()
});

export const zMailAliasesResponse = z.object({
    aliases: z.array(z.string()),
    providerSenderName: z.string().nullish(),
    sendAsProfiles: z.array(zMailSendAsProfile).optional()
});

export const zMailSendDeliveryFailure = z.object({
    reportedAt: z.string(),
    smtpCode: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    threadIds: z.array(z.string()).optional()
});

export const zMailSendDraftSource = z.object({
    id: z.string().nullish(),
    localId: z.string(),
    mailbox: z.string(),
    revision: z.string().nullish()
});

export const zMailSendFile = z.object({
    content: z.string(),
    content_id: z.string().nullish(),
    content_type: z.string().nullish(),
    filename: z.string()
});

export const zMailSendKind = z.enum([
    'new',
    'reply',
    'forward'
]);

export const zMailSendRecipient = z.object({
    email: z.string(),
    name: z.string().nullish()
});

export const zMailSendReleaseRequest = z.object({
    account: z.string()
});

export const zMailSendReleaseResponse = z.object({
    released: z.boolean()
});

export const zMailSendState = z.enum([
    'pending',
    'running',
    'sent',
    'cancelled',
    'failed',
    'unconfirmed'
]);

export const zMailDraft = z.object({
    content: zDraftContent,
    hasAttachments: z.boolean(),
    id: z.string(),
    localId: z.string().nullish(),
    readOnly: z.boolean(),
    replyMessage: z.string().nullish(),
    revision: z.string(),
    sendState: zMailSendState.nullish(),
    thread: z.string().nullish(),
    updatedAt: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailDraftSummary = z.object({
    bcc: z.array(zMailContact),
    cc: z.array(zMailContact),
    id: z.string(),
    localId: z.string().nullish(),
    replyMessage: z.string().nullish(),
    sendState: zMailSendState.nullish(),
    subject: z.string(),
    thread: z.string().nullish(),
    to: z.array(zMailContact),
    updatedAt: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailDraftList = z.object({
    drafts: z.array(zMailDraftSummary),
    incompleteDraftIds: z.array(z.string()),
    nextCursor: z.string().nullish()
});

export const zMailSendCancelResponse = z.object({
    cancelled: z.boolean(),
    jobId: z.string(),
    state: zMailSendState
});

export const zMailSendHistoryEntry = z.object({
    deliveryFailure: zMailSendDeliveryFailure.nullish(),
    errorCode: z.string().nullish(),
    jobId: z.string(),
    sentCopyConfirmedAt: z.string().nullish(),
    state: zMailSendState,
    submittedAt: z.string(),
    undoUntil: z.string().nullish(),
    updatedAt: z.string()
});

export const zMailSendHistoryResponse = z.object({
    items: z.array(zMailSendHistoryEntry),
    truncated: z.boolean()
});

export const zMailSendStatusResponse = z.object({
    errorCode: z.string().nullish(),
    jobId: z.string(),
    messageId: z.string().nullish(),
    state: zMailSendState,
    threadId: z.string().nullish(),
    undoUntil: z.string().nullish()
});

export const zMailSenderDefaults = z.object({
    aliases: z.array(z.string()),
    defaultNewSignature: z.boolean(),
    defaultReplySignature: z.boolean(),
    replyTo: z.string(),
    senderName: z.string().nullish()
});

export const zMailSenderDefaultsPatch = z.object({
    aliases: z.array(z.string()).nullish(),
    defaultNewSignature: z.boolean().nullish(),
    defaultReplySignature: z.boolean().nullish(),
    replyTo: z.string().nullish(),
    senderName: z.string().nullish()
});

export const zMailSenderNameRequest = z.object({
    name: z.string()
});

export const zMailSenderNameResponse = z.object({
    senderName: z.string()
});

export const zMailSentResponse = z.object({
    admissionRejected: z.boolean().nullish(),
    errorCode: z.string().nullish(),
    jobId: z.string().nullish(),
    rejectedRequestKey: z.string().nullish(),
    sent: z.boolean(),
    state: zMailSendState.nullish(),
    undoUntil: z.string().nullish()
});

export const zMailSidebarCountsResponse = z.object({
    allCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    importantCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    junkUnreadCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    trashUnreadCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailSignatureRequest = z.object({
    signatureHtml: z.string()
});

export const zMailSignatureResponse = z.object({
    signatureHtml: z.string()
});

export const zMailSpammedResponse = z.object({
    mutationId: z.string().nullish(),
    spammed: z.boolean()
});

export const zMailStageSourcePartType = z.enum(['attachment', 'cid']);

export const zMailDraftAttachmentFromMessageRequest = z.object({
    account: z.string(),
    clientUploadKey: z.string().nullish(),
    draftLocalId: z.uuid(),
    message: z.string(),
    partId: z.string(),
    partType: zMailStageSourcePartType,
    thread: z.string()
});

export const zMailStagedAttachmentMeta = z.object({
    authGeneration: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    byteSize: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    contentId: z.string().nullish(),
    contentType: z.string(),
    filename: z.string(),
    id: z.uuid(),
    sha256: z.string()
});

export const zMailStagedAttachmentListResponse = z.object({
    attachments: z.array(zMailStagedAttachmentMeta)
});

export const zMailStagedAttachmentRef = z.object({
    byteSize: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    id: z.uuid(),
    sha256: z.string()
});

export const zMailSendRequest = z.object({
    archiveAfterSend: z.boolean().nullish(),
    bcc: z.array(zMailSendRecipient).nullish(),
    body: z.string(),
    cc: z.array(zMailSendRecipient).nullish(),
    delaySeconds: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    draft: zMailSendDraftSource.nullish(),
    files: z.array(zMailSendFile).nullish(),
    fromEmail: z.string().nullish(),
    kind: zMailSendKind,
    message: z.string().nullish(),
    requestKey: z.string(),
    stagedAttachments: z.array(zMailStagedAttachmentRef).nullish(),
    subject: z.string(),
    thread: z.string().nullish(),
    to: z.array(zMailSendRecipient),
    tracking: z.boolean().nullish()
});

export const zMailStarRequest = z.object({
    starred: z.boolean(),
    thread: z.string()
});

export const zMailStarResponse = z.object({
    mutationId: z.string().nullish(),
    starred: z.boolean()
});

export const zMailSyncStatus = z.object({
    dataRevision: z.string().nullish(),
    enabled: z.boolean(),
    error: z.string().nullish(),
    finishedAt: z.string().nullish(),
    lastCompletedAt: z.string().nullish(),
    lastManualCompletedAt: z.string().nullish(),
    lastObservedAt: z.string().nullish(),
    lastReceivedAt: z.string().nullish(),
    lastSyncedAt: z.string().nullish(),
    observedLatestHistoryId: z.string().nullish(),
    processedHistoryId: z.string().nullish(),
    requested: z.boolean().nullish(),
    state: z.string(),
    syncedCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    totalCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    unresolvedBadMessages: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailSyncBatchItem = z.union([
    z.object({
        account: z.string(),
        outcome: z.enum(['ok']),
        status: zMailSyncStatus
    }),
    z.object({
        account: z.string(),
        error: z.string(),
        outcome: z.enum(['error'])
    })
]);

export const zMailSyncBatchResponse = z.object({
    items: z.array(zMailSyncBatchItem)
});

export const zMailThreadActionRequest = z.object({
    thread: z.string()
});

export const zMailThreadRouteResponse = z.object({
    account: z.string(),
    thread: zBaseThread
});

export const zMailTotalCountResponse = z.object({
    totalCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailMessageDetail = z.object({
    attachments: z.array(zMailAttachmentMeta),
    body: z.string(),
    bodyMissing: z.boolean(),
    cc: z.array(zMailContact),
    conversationId: z.string().nullish(),
    files: z.array(z.string()),
    from: z.array(zMailContact),
    id: z.string(),
    inlineAssetRefs: z.array(zMailInlineAssetRef).nullish(),
    inlineIds: z.array(z.string()),
    originalThreadId: z.string().nullish(),
    replyTo: z.array(zMailContact),
    sent: z.boolean().nullish(),
    snippet: z.string(),
    subject: z.string(),
    timestamp: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    to: z.array(zMailContact),
    tracking: zMailTrackingState.nullish(),
    trackingOpenedAt: z.string().nullish(),
    truncated: z.boolean(),
    unread: z.boolean().nullish()
});

export const zMailMessageResponse = z.object({
    message: zMailMessageDetail
});

export const zMailInboxResponse = z.object({
    nextCursor: z.string().nullish(),
    source: z.string().nullish(),
    threads: z.array(zMailThread)
});

export const zMailThreadResponse = z.object({
    conversation: zMailConversationMeta.nullish(),
    messages: z.array(zMailMessageDetail),
    nextCursor: z.string().nullish(),
    refreshing: z.boolean().nullish(),
    source: z.string().nullish()
});

export const zMailTranslationMessageRequest = z.object({
    accountId: z.string(),
    messageId: z.string(),
    retry: z.boolean().nullish(),
    threadId: z.string()
});

export const zMailTranslationMode = z.enum(['manual', 'automatic']);

export const zMailTranslationPreferences = z.object({
    aiModelId: z.string().nullish(),
    aiProviderId: z.string().nullish(),
    enabled: z.boolean(),
    mode: zMailTranslationMode,
    provider: zMailTranslationProvider,
    targetLanguage: z.string()
});

export const zMailTranslationStatus = z.enum([
    'missing',
    'pending',
    'ready',
    'failed'
]);

export const zMailTranslationMessageResponse = z.object({
    errorCode: z.string().nullish(),
    status: zMailTranslationStatus,
    translatedText: z.string().nullish()
});

export const zMailTrashRequest = z.object({
    restore: z.boolean().nullish(),
    thread: z.string()
});

export const zMailTrashResponse = z.union([
    z.object({
        mutationId: z.string().nullish(),
        restored: z.boolean()
    }),
    z.object({
        mutationId: z.string().nullish(),
        trashed: z.boolean()
    })
]);

export const zMailUnreadCountResponse = z.object({
    unreadCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zMailUnreadRequest = z.object({
    message: z.string().nullish(),
    thread: z.string(),
    unread: z.boolean()
});

export const zMailUnreadResponse = z.object({
    mutationId: z.string().nullish(),
    unread: z.boolean()
});

export const zMailWebhookFailureSummary = z.object({
    address: z.string(),
    attempts: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    errorCode: z.string(),
    lastAttemptAt: z.string(),
    reconciled: z.boolean(),
    status: z.string()
});

export const zMailHealthSummaryResponse = z.object({
    accounts: z.array(zMailAccountHealthSummary),
    latestWebhookFinishedAt: z.string().nullish(),
    latestWebhookReceivedAt: z.string().nullish(),
    notifications: zMailNotificationHealthSummary.nullish(),
    overallStatus: z.string(),
    sendFailed7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    sendSucceeded7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    sendUnconfirmed: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    webhookErrors7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    webhookExhausted7d: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    webhookPending: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    webhookRecentFailures: z.array(zMailWebhookFailureSummary),
    webhookRetrying: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    windowDescription: z.string()
});

export const zMailWebhookStatusResponse = z.object({
    messageEvents: z.array(z.string()),
    state: z.string()
});

export const zMailTranslationMessageGetResponse = zMailTranslationMessageResponse;

export const zMailTranslationMessageRunBody = zMailTranslationMessageRequest;

export const zMailTranslationMessageRunResponse = zMailTranslationMessageResponse;

export const zMailTranslationPreferencesGetResponse = zMailTranslationPreferences;

export const zMailTranslationPreferencesUpdateBody = zMailTranslationPreferences;

export const zMailTranslationPreferencesUpdateResponse = zMailTranslationPreferences;

export const zMailAccountsResponse2 = zMailAccountsResponse;

export const zMailAliasesResponse2 = zMailAliasesResponse;

export const zMailArchiveBody = zMailTrashRequest;

export const zMailArchiveResponse = zMailArchivedResponse;

export const zMailAttachmentResponse = z.string();

export const zMailConnectionCheckResponse2 = zMailConnectionCheckResponse;

export const zMailConnectionDetailsResponse2 = zMailConnectionDetailsResponse;

export const zMailConnectionTestResponse2 = zMailConnectionTestResponse;

export const zMailContactPictureResponse2 = zMailContactPictureResponse;

export const zMailConversationMetaResponse = zMailConversationMeta;

export const zMailConversationMergeBody = zMailConversationMergeRequest;

export const zMailConversationMergeResponse = zMailConversationMeta;

export const zMailConversationSearchResponse2 = zMailConversationSearchResponse;

export const zMailConversationSplitBody = zMailConversationSplitRequest;

export const zMailConversationSplitResponse2 = zMailConversationSplitResponse;

export const zMailConversationRenameBody = zMailConversationRenameRequest;

export const zMailConversationRenameResponse = zMailConversationMeta;

export const zMailConversationUnlinkBody = zMailConversationUnlinkRequest;

export const zMailConversationUnlinkResponse2 = zMailConversationUnlinkResponse;

export const zMailDesktopSyncResponse = zDesktopMailSyncResponse;

export const zMailDisconnectBody = zMailDisconnectRequest;

export const zMailDisconnectResponse = zMailDisconnectedResponse;

export const zListMailDraftsResponse = zMailDraftList;

export const zMailDraftAttachmentDeleteResponse2 = zMailDraftAttachmentDeleteResponse;

export const zMailDraftAttachmentListResponse = zMailStagedAttachmentListResponse;

export const zMailDraftAttachmentUploadBody = z.array(z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }));

export const zMailDraftAttachmentUploadResponse = zMailStagedAttachmentMeta;

export const zMailDraftAttachmentStageFromMessageBody = zMailDraftAttachmentFromMessageRequest;

export const zMailDraftAttachmentStageFromMessageResponse = zMailStagedAttachmentMeta;

export const zGetMailDraftResponse = zMailDraft;

export const zDiscardMailDraftBody = zMailDraftDiscard;

export const zDiscardMailDraftResponse = zMailDraftDiscarded;

export const zSaveMailDraftBody = zMailDraftWrite;

export const zSaveMailDraftResponse = zMailDraft;

export const zReadMailDraftVersionResponse = zDraftVersion;

export const zMailHealthSummaryResponse2 = zMailHealthSummaryResponse;

export const zMailInboxResponse2 = zMailInboxResponse;

export const zMailInlineImageResponse2 = zMailInlineImageResponse;

export const zMailMessageResponse2 = zMailMessageResponse;

export const zMailMutationStatusResponse2 = zMailMutationStatusResponse;

export const zMailNotificationPreviewResponse2 = zMailNotificationPreviewResponse;

export const zMailResyncBody = zEmptyObject;

export const zMailResyncResponse = zMailSyncStatus;

export const zMailSendBody = zMailSendRequest;

export const zMailSendResponse = zMailSentResponse;

export const zMailSendHistoryResponse2 = zMailSendHistoryResponse;

export const zMailSendStatusResponse2 = zMailSendStatusResponse;

export const zMailSendCancelResponse2 = zMailSendCancelResponse;

export const zMailSendReleaseBody = zMailSendReleaseRequest;

export const zMailSendReleaseResponse2 = zMailSendReleaseResponse;

export const zMailSenderDefaultsBody = zMailSenderDefaultsPatch;

export const zMailSenderDefaultsResponse = zMailSenderDefaults;

export const zMailSenderNameBody = zMailSenderNameRequest;

export const zMailSenderNameResponse2 = zMailSenderNameResponse;

export const zMailSidebarCountsResponse2 = zMailSidebarCountsResponse;

export const zMailSignatureBody = zMailSignatureRequest;

export const zMailSignatureResponse2 = zMailSignatureResponse;

export const zMailSpamBody = zMailThreadActionRequest;

export const zMailSpamResponse = zMailSpammedResponse;

export const zMailStarBody = zMailStarRequest;

export const zMailStarResponse2 = zMailStarResponse;

export const zMailSyncRetryBody = zEmptyObject;

export const zMailSyncRetryResponse = zMailSyncStatus;

export const zMailSyncResponse = zMailSyncStatus;

export const zMailSyncBatchResponse2 = zMailSyncBatchResponse;

export const zMailThreadResponse2 = zMailThreadResponse;

export const zMailThreadRouteResponse2 = zMailThreadRouteResponse;

export const zMailTotalCountResponse2 = zMailTotalCountResponse;

export const zMailTrashBody = zMailTrashRequest;

export const zMailTrashResponse2 = zMailTrashResponse;

export const zMailUnreadBody = zMailUnreadRequest;

export const zMailUnreadResponse2 = zMailUnreadResponse;

export const zMailUnreadCountResponse2 = zMailUnreadCountResponse;

export const zMailWebhookStatusResponse2 = zMailWebhookStatusResponse;
