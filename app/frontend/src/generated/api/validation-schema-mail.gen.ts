// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zEmptyObject, zMailContact, zMailThread, zMailTrackingState, zMailTranslationProvider } from './validation-schema-common.gen.ts';

export const zBaseThread = z.strictObject({
    id: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    starred: z.boolean(),
    subject: z.string(),
    unread: z.boolean()
});

export const zDraftVersion = z.object({
    readOnly: z.boolean(),
    revision: z.string()
});

export const zMailAccountHealthSummary = z.strictObject({
    accountId: z.string(),
    address: z.string(),
    connected: z.boolean(),
    disconnectedAt: z.string().nullish(),
    lastCompletedAt: z.string().nullish(),
    lastFullAt: z.string().nullish(),
    lastRepairAt: z.string().nullish(),
    lastSyncedAt: z.string().nullish(),
    localMessageCount: z.int().gte(0),
    nextAt: z.string().nullish(),
    provider: z.string(),
    syncAttempts: z.int().gte(0),
    syncError: z.string().nullish(),
    syncState: z.string()
});

export const zMailArchivedResponse = z.strictObject({
    archived: z.boolean()
});

export const zMailAttachmentMeta = z.strictObject({
    assetRef: z.string().nullish(),
    authGeneration: z.int().nullish(),
    byteSize: z.int().gte(0).nullable(),
    contentType: z.string(),
    filename: z.string(),
    id: z.string().regex(/^[a-f0-9]{64}$/),
    sourceRevision: z.string().nullish()
});

export const zDraftContent = z.strictObject({
    bcc: z.array(zMailContact),
    cc: z.array(zMailContact),
    fromEmail: z.string().nullish(),
    subject: z.string(),
    text: z.string(),
    to: z.array(zMailContact)
});

export const zMailContactPictureResponse = z.strictObject({
    source: z.string().nullish(),
    url: z.string().nullable()
});

export const zMailConversationLinkSource = z.enum([
    'automatic_reply',
    'manual',
    'message_reference'
]);

export const zMailConversationMergeRequest = z.strictObject({
    account: z.string(),
    preferredConversationId: z.string().nullish(),
    targets: z.array(z.string())
});

export const zMailConversationRenameRequest = z.strictObject({
    account: z.string(),
    conversationId: z.string(),
    customSubject: z.string().nullish()
});

export const zMailConversationSearchItem = z.strictObject({
    conversationId: z.string().nullish(),
    isMerged: z.boolean(),
    lastActivityAt: z.int().gte(0).nullish(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    participants: z.array(zMailContact),
    providerThreadId: z.string(),
    snippet: z.string().nullish(),
    subject: z.string().nullish(),
    targetId: z.string(),
    threadId: z.string()
});

export const zMailConversationSearchResponse = z.strictObject({
    items: z.array(zMailConversationSearchItem)
});

export const zMailConversationSplitRequest = z.strictObject({
    account: z.string(),
    conversationId: z.string()
});

export const zMailConversationSplitResponse = z.strictObject({
    conversationId: z.string(),
    dissolved: z.boolean()
});

export const zMailConversationThreadInfo = z.strictObject({
    lastActivityAt: z.int().gte(0).nullish(),
    linkSource: zMailConversationLinkSource.nullish(),
    linkedAt: z.string().nullish(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    providerThreadId: z.string(),
    subject: z.string().nullish(),
    threadId: z.string()
});

export const zMailConversationMeta = z.strictObject({
    conversationId: z.string().nullish(),
    customSubject: z.string().nullish(),
    isMerged: z.boolean(),
    messageCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    pendingLinkCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    providerThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    threads: z.array(zMailConversationThreadInfo)
});

export const zMailConversationUnlinkRequest = z.strictObject({
    account: z.string(),
    conversationId: z.string(),
    threadId: z.string()
});

export const zMailConversationUnlinkResponse = z.strictObject({
    conversationId: z.string(),
    dissolved: z.boolean(),
    remainingThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zMailDisconnectRequest = z.strictObject({
    confirmEmail: z.string()
});

export const zMailDisconnectedResponse = z.strictObject({
    disconnected: z.boolean()
});

export const zMailDraftAttachmentDeleteResponse = z.strictObject({
    deleted: z.boolean()
});

export const zMailDraftDiscard = z.strictObject({
    id: z.string(),
    revision: z.string()
});

export const zMailDraftDiscarded = z.object({
    discarded: z.boolean()
});

export const zMailDraftWrite = z.strictObject({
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

export const zMailConnectionCheckResponse = z.strictObject({
    checkedAt: z.string(),
    state: zMailHealthState
});

export const zMailConnectionDetailsResponse = z.strictObject({
    checkedAt: z.string(),
    createdAt: z.string().nullish(),
    scopes: z.array(z.string()).nullish(),
    state: zMailHealthState,
    updatedAt: z.string().nullish()
});

export const zMailConnectionTestResponse = z.strictObject({
    checkedAt: z.string(),
    readable: z.boolean(),
    state: zMailHealthState
});

export const zMailInlineAssetRef = z.strictObject({
    assetRef: z.string(),
    authGeneration: z.int().nullish(),
    cid: z.string(),
    sourceRevision: z.string()
});

export const zDesktopMailSyncItem = z.strictObject({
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
    threadLastActivityAt: z.int().gte(0).nullish(),
    threadSubject: z.string(),
    timestamp: z.int().gte(0).nullish(),
    to: z.array(zMailContact),
    truncated: z.boolean(),
    unread: z.boolean()
});

export const zDesktopMailSyncResponse = z.strictObject({
    archiveReady: z.boolean(),
    hasMore: z.boolean(),
    items: z.array(zDesktopMailSyncItem),
    nextCursorId: z.string().nullish(),
    nextCursorTs: z.string().nullish(),
    serverTime: z.string()
});

export const zMailInlineImagePurpose = z.enum(['forward']);

export const zMailInlineImageResponse = z.strictObject({
    url: z.string()
});

export const zMailMessagePurpose = z.enum(['compose']);

export const zMailMutationState = z.enum([
    'pending',
    'succeeded',
    'failed'
]);

export const zMailMutationStatusResponse = z.strictObject({
    errorCode: z.string().nullish(),
    state: zMailMutationState
});

export const zMailNotificationHealthSummary = z.strictObject({
    activeSubscriptions: z.int().gte(0).optional(),
    failedJobs7d: z.int().gte(0),
    foregroundAcknowledged7d: z.int().gte(0),
    oldestDueAt: z.string().nullish(),
    processedWithoutDelivery7d: z.int().gte(0),
    pushServiceAccepted7d: z.int().gte(0),
    queued: z.int().gte(0)
});

export const zMailPreviewItem = z.strictObject({
    id: z.string(),
    sender: z.string(),
    senderEmail: z.string(),
    snippet: z.string(),
    subject: z.string(),
    threadId: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/).optional(),
    timestamp: z.int().gte(0)
});

export const zMailNotificationPreviewResponse = z.strictObject({
    messages: z.array(zMailPreviewItem)
});

export const zMailSendAsProfile = z.strictObject({
    displayName: z.string().nullish(),
    email: z.string(),
    isDefault: z.boolean().optional(),
    isPrimary: z.boolean().optional(),
    replyTo: z.string().nullish(),
    signature: z.string().nullish()
});

export const zMailAliasesResponse = z.strictObject({
    aliases: z.array(z.string()),
    providerSenderName: z.string().nullable(),
    sendAsProfiles: z.array(zMailSendAsProfile).optional()
});

export const zMailSendDeliveryFailure = z.strictObject({
    reportedAt: z.string(),
    smtpCode: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    threadIds: z.array(z.string()).max(2).optional()
});

export const zMailSendDraftSource = z.strictObject({
    id: z.string().min(1).max(1024).optional(),
    localId: z.uuid(),
    mailbox: z.string().regex(/^[a-f0-9]{64}$/),
    revision: z.string().regex(/^[a-fA-F0-9]{64}$/).optional()
});

export const zMailSendFile = z.strictObject({
    content: z.string(),
    content_id: z.string().nullish(),
    content_type: z.string().optional(),
    filename: z.string().max(255)
});

export const zMailSendKind = z.enum([
    'new',
    'reply',
    'forward'
]);

export const zMailSendRecipient = z.strictObject({
    email: z.string().max(320),
    name: z.string().max(400).nullish()
});

export const zMailSendReleaseRequest = z.strictObject({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSendReleaseResponse = z.strictObject({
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
    updatedAt: z.int().nullish()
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
    updatedAt: z.int().nullish()
});

export const zMailDraftList = z.object({
    drafts: z.array(zMailDraftSummary),
    incompleteDraftIds: z.array(z.string()),
    nextCursor: z.string().nullish()
});

export const zMailSendCancelResponse = z.strictObject({
    cancelled: z.boolean(),
    jobId: z.string(),
    state: zMailSendState
});

export const zMailSendHistoryEntry = z.strictObject({
    deliveryFailure: zMailSendDeliveryFailure.nullish(),
    errorCode: z.string().nullish(),
    jobId: z.string(),
    sentCopyConfirmedAt: z.string().nullish(),
    state: zMailSendState,
    submittedAt: z.string(),
    undoUntil: z.string().nullish(),
    updatedAt: z.string()
});

export const zMailSendHistoryResponse = z.strictObject({
    items: z.array(zMailSendHistoryEntry).max(40),
    truncated: z.boolean()
});

export const zMailSendStatusResponse = z.strictObject({
    errorCode: z.string().nullish(),
    jobId: z.string(),
    messageId: z.string().nullish(),
    state: zMailSendState,
    threadId: z.string().nullish(),
    undoUntil: z.string().nullish()
});

export const zMailSenderDefaults = z.strictObject({
    aliases: z.array(z.string()).max(10),
    defaultNewSignature: z.boolean(),
    defaultReplySignature: z.boolean(),
    replyTo: z.string(),
    senderName: z.string().nullish()
});

export const zMailSenderDefaultsPatch = z.strictObject({
    aliases: z.array(z.string()).max(10).optional(),
    defaultNewSignature: z.boolean().optional(),
    defaultReplySignature: z.boolean().optional(),
    replyTo: z.string().optional(),
    senderName: z.string().optional()
});

export const zMailSenderNameRequest = z.strictObject({
    name: z.string()
});

export const zMailSenderNameResponse = z.strictObject({
    senderName: z.string()
});

export const zMailSentResponse = z.strictObject({
    admissionRejected: z.boolean().nullish(),
    errorCode: z.string().nullish(),
    jobId: z.string().nullish(),
    rejectedRequestKey: z.string().nullish(),
    sent: z.boolean(),
    state: zMailSendState.nullish(),
    undoUntil: z.string().nullish()
});

export const zMailSidebarCountsResponse = z.strictObject({
    allCount: z.int().gte(0).nullable(),
    importantCount: z.int().gte(0).nullable(),
    junkUnreadCount: z.int().gte(0).nullable(),
    trashUnreadCount: z.int().gte(0).nullable()
});

export const zMailSignatureRequest = z.strictObject({
    signatureHtml: z.string()
});

export const zMailSignatureResponse = z.strictObject({
    signatureHtml: z.string()
});

export const zMailSpammedResponse = z.strictObject({
    mutationId: z.string().nullish(),
    spammed: z.boolean()
});

export const zMailStageSourcePartType = z.enum(['attachment', 'cid']);

export const zMailDraftAttachmentFromMessageRequest = z.strictObject({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    clientUploadKey: z.string().max(128).optional(),
    draftLocalId: z.uuid(),
    message: z.string().regex(/^[a-f0-9]{64}$/),
    partId: z.string().min(1).max(512),
    partType: zMailStageSourcePartType,
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/)
});

export const zMailStagedAttachmentMeta = z.strictObject({
    authGeneration: z.int().gte(0),
    byteSize: z.int().gte(0),
    contentId: z.string().nullish(),
    contentType: z.string(),
    filename: z.string(),
    id: z.uuid(),
    sha256: z.string()
});

export const zMailStagedAttachmentListResponse = z.strictObject({
    attachments: z.array(zMailStagedAttachmentMeta)
});

export const zMailStagedAttachmentRef = z.strictObject({
    byteSize: z.int().gte(0).lte(18000000),
    id: z.uuid(),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/)
});

export const zMailSendRequest = z.strictObject({
    archiveAfterSend: z.boolean().optional(),
    bcc: z.array(zMailSendRecipient).max(50).nullish(),
    body: z.string().min(1),
    cc: z.array(zMailSendRecipient).max(50).nullish(),
    delaySeconds: z.int().gte(0).lte(30).optional(),
    draft: zMailSendDraftSource.optional(),
    files: z.array(zMailSendFile).max(40).optional(),
    fromEmail: z.string().max(320).optional(),
    kind: zMailSendKind,
    message: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    requestKey: z.string(),
    scheduledAt: z.string().max(40).optional(),
    stagedAttachments: z.array(zMailStagedAttachmentRef).max(40).optional(),
    subject: z.string().max(998),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/).optional(),
    to: z.array(zMailSendRecipient).min(1).max(50),
    tracking: z.boolean().optional()
});

export const zMailStarRequest = z.strictObject({
    starred: z.boolean(),
    thread: z.string()
});

export const zMailStarResponse = z.strictObject({
    mutationId: z.string().nullish(),
    starred: z.boolean()
});

export const zMailSyncStatus = z.strictObject({
    dataRevision: z.string().nullish(),
    enabled: z.boolean(),
    error: z.string().nullish(),
    finishedAt: z.string().nullish(),
    lastCompletedAt: z.string().nullable(),
    lastManualCompletedAt: z.string().nullish(),
    lastObservedAt: z.string().nullish(),
    lastReceivedAt: z.string().nullish(),
    lastSyncedAt: z.string().nullish(),
    observedLatestHistoryId: z.string().nullish(),
    processedHistoryId: z.string().nullish(),
    requested: z.boolean().nullish(),
    state: z.string(),
    syncedCount: z.int().gte(0),
    totalCount: z.int().gte(0).nullable(),
    unresolvedBadMessages: z.int().gte(0).nullish()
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

export const zMailSyncBatchResponse = z.strictObject({
    items: z.array(zMailSyncBatchItem)
});

export const zMailThreadActionRequest = z.strictObject({
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/)
});

export const zMailThreadCacheMode = z.enum(['archive']);

export const zMailThreadRouteResponse = z.strictObject({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: zBaseThread
});

export const zMailThreadScopeMode = z.enum(['conversation', 'original_thread']);

export const zMailTotalCountResponse = z.strictObject({
    totalCount: z.int().gte(0).nullable()
});

export const zMailTrackingResponse = z.strictObject({
    opened: z.record(z.string(), z.string()),
    pending: z.array(z.string())
});

export const zMailMessageDetail = z.strictObject({
    attachments: z.array(zMailAttachmentMeta),
    body: z.string(),
    bodyMissing: z.boolean(),
    cc: z.array(zMailContact),
    conversationId: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/).optional(),
    files: z.array(z.string()),
    from: z.array(zMailContact),
    id: z.string().regex(/^[a-f0-9]{64}$/),
    inlineAssetRefs: z.array(zMailInlineAssetRef).nullish(),
    inlineIds: z.array(z.string()),
    originalThreadId: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/).optional(),
    replyTo: z.array(zMailContact),
    sent: z.boolean().nullish(),
    snippet: z.string(),
    subject: z.string(),
    timestamp: z.int().gte(0).nullable(),
    to: z.array(zMailContact),
    tracking: zMailTrackingState.nullish(),
    trackingOpenedAt: z.string().nullish(),
    truncated: z.boolean(),
    unread: z.boolean().nullish()
});

export const zMailMessageResponse = z.strictObject({
    message: zMailMessageDetail
});

export const zMailInboxResponse = z.strictObject({
    nextCursor: z.string().nullable(),
    source: z.string().regex(/^archive$/).optional(),
    threads: z.array(zMailThread)
});

export const zMailThreadResponse = z.strictObject({
    conversation: zMailConversationMeta.nullish(),
    messages: z.array(zMailMessageDetail),
    nextCursor: z.string().nullable(),
    refreshing: z.boolean().nullish(),
    source: z.string().regex(/^archive$/).optional()
});

export const zMailTranslationMessageRequest = z.strictObject({
    accountId: z.string(),
    messageId: z.string(),
    retry: z.boolean().nullish(),
    threadId: z.string()
});

export const zMailTranslationMode = z.enum(['manual', 'automatic']);

export const zMailTranslationPreferences = z.strictObject({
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

export const zMailTrashRequest = z.strictObject({
    restore: z.boolean().optional(),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/)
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

export const zMailUnreadCountResponse = z.strictObject({
    unreadCount: z.int().gte(0).nullable()
});

export const zMailUnreadRequest = z.strictObject({
    message: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    unread: z.boolean()
});

export const zMailUnreadResponse = z.strictObject({
    mutationId: z.string().nullish(),
    unread: z.boolean()
});

export const zMailView = z.enum([
    'inbox',
    'important',
    'other',
    'unread',
    'starred',
    'sent',
    'all',
    'archive',
    'junk',
    'trash'
]);

export const zMailWebhookFailureSummary = z.strictObject({
    address: z.string(),
    attempts: z.int(),
    errorCode: z.string(),
    lastAttemptAt: z.string(),
    reconciled: z.boolean(),
    status: z.string()
});

export const zMailHealthSummaryResponse = z.strictObject({
    accounts: z.array(zMailAccountHealthSummary),
    latestWebhookFinishedAt: z.string().nullish(),
    latestWebhookReceivedAt: z.string().nullish(),
    notifications: zMailNotificationHealthSummary.nullish(),
    overallStatus: z.string(),
    sendFailed7d: z.int().gte(0),
    sendSucceeded7d: z.int().gte(0),
    sendUnconfirmed: z.int().gte(0),
    webhookErrors7d: z.int().gte(0),
    webhookExhausted7d: z.int().gte(0).optional(),
    webhookPending: z.int().gte(0),
    webhookRecentFailures: z.array(zMailWebhookFailureSummary).optional(),
    webhookRetrying: z.int().gte(0).optional(),
    windowDescription: z.string()
});

export const zMailWebhookStatusResponse = z.strictObject({
    messageEvents: z.array(z.string()),
    state: z.string()
});

export const zScheduledMailItem = z.object({
    fileCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    jobId: z.string(),
    kind: zMailSendKind,
    requestKey: z.string(),
    revision: z.string(),
    scheduledAt: z.string(),
    subject: z.string(),
    to: z.array(z.string())
});

export const zScheduledMailList = z.object({
    items: z.array(zScheduledMailItem),
    nextCursor: z.string().optional()
});

export const zScheduledSendAction = z.enum([
    'cancel',
    'sendNow',
    'reschedule'
]);

export const zScheduledSendChange = z.strictObject({
    action: zScheduledSendAction,
    jobId: z.string(),
    revision: z.string(),
    scheduledAt: z.string().max(40).optional()
});

export const zScheduledSendChanged = z.object({
    ok: z.boolean()
});

export const zMailTranslationMessageGetQuery = z.object({
    accountId: z.string(),
    threadId: z.string(),
    messageId: z.string()
});

export const zMailTranslationMessageRunBody = zMailTranslationMessageRequest;

export const zMailTranslationPreferencesUpdateBody = zMailTranslationPreferences;

export const zMailAliasesQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailArchiveBody = zMailTrashRequest;

export const zMailArchiveQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailConnectionCheckQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailConnectionDetailsQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailConnectionTestQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailContactPictureQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    email: z.string().max(320).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
});

export const zMailConversationMetaQuery = z.object({
    account: z.string(),
    target: z.string()
});

export const zMailConversationMergeBody = zMailConversationMergeRequest;

export const zMailConversationSearchQuery = z.object({
    account: z.string(),
    q: z.string().nullish(),
    exclude: z.string().nullish(),
    limit: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zMailConversationSplitBody = zMailConversationSplitRequest;

export const zMailConversationRenameBody = zMailConversationRenameRequest;

export const zMailConversationUnlinkBody = zMailConversationUnlinkRequest;

export const zMailDesktopSyncQuery = z.object({
    account: z.string(),
    sinceAt: z.string().nullish(),
    updatedAfter: z.string().nullish(),
    cursorTs: z.string().nullish(),
    cursorId: z.string().nullish(),
    limit: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zMailDisconnectBody = zMailDisconnectRequest;

export const zMailDisconnectQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zListMailDraftsQuery = z.object({
    account: z.string(),
    cursor: z.string().nullish(),
    retryDraftId: z.string().nullish()
});

export const zMailDraftAttachmentDeleteQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    draftLocalId: z.uuid(),
    attachmentId: z.uuid().nullish(),
    clientUploadKey: z.string().min(1).max(128).nullish(),
    prepareKey: z.uuid().nullish(),
    finishPreparation: z.boolean().nullish()
});

export const zMailDraftAttachmentListQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    draftLocalId: z.uuid()
});

export const zMailDraftAttachmentUploadQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    draftLocalId: z.uuid(),
    filename: z.string().min(1).max(255),
    contentType: z.string().max(255).nullish(),
    contentId: z.string().max(255).nullish(),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).nullish(),
    clientUploadKey: z.string().max(128).nullish()
});

export const zMailDraftAttachmentStageFromMessageBody = zMailDraftAttachmentFromMessageRequest;

export const zGetMailDraftQuery = z.object({
    account: z.string(),
    id: z.string()
});

export const zDiscardMailDraftBody = zMailDraftDiscard;

export const zDiscardMailDraftQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zSaveMailDraftBody = zMailDraftWrite;

export const zSaveMailDraftQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zReadMailDraftVersionQuery = z.object({
    account: z.string(),
    id: z.string()
});

export const zMailInboxQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    cursor: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
    view: zMailView.nullish(),
    search: z.string().max(200).nullish()
});

export const zMailInlineImageQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    message: z.string().regex(/^[a-f0-9]{64}$/),
    cid: z.string().regex(/^[\w.@+-]{1,256}$/),
    purpose: zMailInlineImagePurpose.nullish()
});

export const zMailMessageQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    message: z.string().regex(/^[a-f0-9]{64}$/),
    purpose: zMailMessagePurpose.optional()
});

export const zMailMutationStatusQuery = z.object({
    account: z.string(),
    jobId: z.string()
});

export const zMailNotificationPreviewQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailResyncBody = zEmptyObject.nullable();

export const zMailResyncQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailScheduledListQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    cursor: z.string().max(100).nullish()
});

export const zMailScheduledChangeBody = zScheduledSendChange;

export const zMailScheduledChangeQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSendBody = zMailSendRequest;

export const zMailSendQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSendHistoryQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    includeThreadRefs: z.boolean().nullish()
});

export const zMailSendStatusPath = z.object({
    jobId: z.string()
});

export const zMailSendCancelPath = z.object({
    jobId: z.string()
});

export const zMailSendReleaseBody = zMailSendReleaseRequest;

export const zMailSendReleasePath = z.object({
    jobId: z.string()
});

export const zMailSenderDefaultsBody = zMailSenderDefaultsPatch;

export const zMailSenderDefaultsQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSenderNameBody = zMailSenderNameRequest;

export const zMailSenderNameQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSidebarCountsQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSignatureBody = zMailSignatureRequest;

export const zMailSignatureQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSpamBody = zMailThreadActionRequest;

export const zMailSpamQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    async: z.boolean().nullish()
});

export const zMailStarBody = zMailStarRequest;

export const zMailStarQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    async: z.boolean().nullish()
});

export const zMailSyncRetryBody = zEmptyObject.nullable();

export const zMailSyncRetryQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSyncQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailSyncBatchQuery = z.object({
    accounts: z.string()
});

export const zMailThreadQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    cursor: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
    cache: zMailThreadCacheMode.nullish(),
    scope: zMailThreadScopeMode.nullish()
});

export const zMailThreadRouteQuery2 = z.object({
    thread: z.string().regex(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/)
});

export const zMailTotalCountQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailTrackingQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    refs: z.string().min(1).max(3249)
});

export const zMailTrashBody = zMailTrashRequest;

export const zMailTrashQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    async: z.boolean().nullish()
});

export const zMailUnreadBody = zMailUnreadRequest;

export const zMailUnreadQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    async: z.boolean().nullish()
});

export const zMailUnreadCountQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});

export const zMailWebhookStatusQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/)
});
