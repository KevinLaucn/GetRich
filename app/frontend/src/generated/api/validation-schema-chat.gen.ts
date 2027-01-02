// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zChatAttachmentMeta, zChatInteraction, zMessageDeliveryStatus } from './validation-schema-common.gen.ts';
import { zChatChannel, zSocialInboxAccount, zSocialInboxChannel } from './validation-schema-core.gen.ts';

export const zAuthorizationState = z.enum([
    'authorized',
    'unconfigured',
    'expired',
    'insufficient_permissions',
    'billing_limited',
    'unavailable'
]);

export const zChatChangeRequest = z.strictObject({
    cursor: z.string().nullish()
});

export const zChatChangeResponse = z.object({
    cursor: z.string()
});

export const zChatConnectionConversationsRequest = z.object({
    archived: z.boolean().optional(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    cursor: z.string().nullish(),
    limit: z.int().gte(0).nullish(),
    trackedUnread: z.array(z.uuid()).max(1000).optional()
});

export const zChatConnectionMessagesRequest = z.object({
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    cursor: z.string().nullish(),
    externalThreadKey: z.string(),
    limit: z.int().gte(0).nullish()
});

export const zChatConnectionStarRequest = z.strictObject({
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string(),
    starred: z.boolean()
});

export const zChatConnectionStarResponse = z.object({
    starred: z.boolean()
});

export const zChatParticipantRequest = z.strictObject({
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string()
});

export const zChatProviderKind = z.enum([
    'native_website',
    'meta',
    'zernio',
    'wechat_ilink'
]);

export const zChatConnectionSendRequest = z.object({
    attachmentId: z.uuid().nullish(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string(),
    idempotencyKey: z.string(),
    interaction: zChatInteraction.nullish(),
    text: z.string()
});

export const zChatResolveSendIntentResponse = z.object({
    resolved: z.boolean()
});

export const zChatSendIntentQuery = z.object({
    attachmentSha: z.string().nullish(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string(),
    interaction: zChatInteraction.nullish(),
    requestId: z.uuid().nullish(),
    text: z.string()
});

export const zChatSendIntentResolution = z.enum(['user_confirmed_sent', 'user_confirmed_not_sent']);

export const zChatResolveSendIntentRequest = z.object({
    attachmentSha: z.string().nullish(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string(),
    interaction: zChatInteraction.nullish(),
    requestId: z.uuid(),
    resolution: zChatSendIntentResolution,
    text: z.string()
});

export const zChatUnresolvedSendIntent = z.object({
    authGeneration: z.uuid(),
    canResolve: z.boolean(),
    createdAt: z.string(),
    requestId: z.uuid(),
    status: z.string()
});

export const zChatSendIntentStatusResponse = z.object({
    exactResolution: z.string().nullish(),
    exactStatus: z.string().nullish(),
    intent: zChatUnresolvedSendIntent.nullish()
});

export const zConnectionState = z.enum([
    'connected',
    'disconnected',
    'disabled',
    'pending_verification'
]);

export const zExternalContactProfile = z.object({
    avatarUrl: z.string().nullish(),
    displayName: z.string().nullish(),
    externalId: z.string(),
    username: z.string().nullish()
});

export const zChatConnectionSendResponse = z.object({
    deliveryStatus: zMessageDeliveryStatus,
    externalMessageId: z.string().nullish(),
    externalThreadKey: z.string()
});

export const zMessageDirection = z.enum([
    'inbound',
    'outbound',
    'system',
    'internal_note'
]);

export const zMessageVisibility = z.enum(['public', 'internal']);

export const zChatMessage = z.object({
    attachments: z.array(zChatAttachmentMeta),
    canQuote: z.boolean().optional(),
    channel: zChatChannel,
    connectionId: z.uuid(),
    deleted: z.boolean().optional(),
    deliveryStatus: zMessageDeliveryStatus,
    direction: zMessageDirection,
    echo: z.boolean().optional(),
    externalMessageId: z.string(),
    externalThreadKey: z.string(),
    interaction: zChatInteraction.nullish(),
    messageId: z.uuid().nullish(),
    provider: zChatProviderKind,
    sentAt: z.string(),
    text: z.string(),
    visibility: zMessageVisibility
});

export const zNativeWebsiteConnectionUpdateRequest = z.object({
    enabled: z.boolean()
});

export const zNativeWebsiteMarkReadRequest = z.object({
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    externalThreadKey: z.string(),
    seenMessageId: z.string()
});

export const zNativeWebsiteMarkReadResponse = z.object({
    receiptSent: z.boolean().optional(),
    unreadCount: z.int().gte(0).nullish()
});

export const zPresenceStatus = z.enum(['online', 'offline']);

export const zChatConversation = z.object({
    accountDisplayName: z.string().nullish(),
    archived: z.boolean(),
    channel: zChatChannel,
    connectionId: z.uuid(),
    conversationId: z.uuid().nullish(),
    displayNumber: z.int().gte(0).nullish(),
    externalAccountId: z.string(),
    externalThreadKey: z.string(),
    lastMessagePreview: z.string().nullish(),
    participantAvatar: z.string().nullish(),
    participantId: z.string().nullish(),
    participantName: z.string().nullish(),
    participantUsername: z.string().nullish(),
    presence: zPresenceStatus.nullish(),
    provider: zChatProviderKind,
    starred: z.boolean().optional(),
    unreadCount: z.int().gte(0),
    unreadCountKnown: z.boolean().nullish(),
    updatedAt: z.string()
});

export const zChatConnectionConversationsResponse = z.object({
    hasMore: z.boolean(),
    items: z.array(zChatConversation),
    nextCursor: z.string().nullish(),
    unreadCounts: z.record(z.string(), z.int().gte(0)).optional()
});

export const zProviderCapabilities = z.object({
    archiveConversation: z.boolean(),
    attachmentMaxBytes: z.int().gte(0).optional(),
    audioAttachments: z.boolean().optional(),
    editMessage: z.boolean(),
    fileAttachments: z.boolean(),
    historyPagination: z.boolean(),
    imageAttachments: z.boolean(),
    initiateConversation: z.boolean(),
    internalMarkRead: z.boolean().optional(),
    internalNotes: z.boolean(),
    listArchived: z.boolean().optional(),
    manualSendReconciliation: z.boolean().optional(),
    markSeen: z.boolean().optional(),
    participantProfile: z.boolean().optional(),
    presence: z.boolean(),
    quickReplyLimit: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).optional(),
    quoteReply: z.boolean().optional(),
    readReceipts: z.boolean(),
    recentHistoryLimit: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    replyWindowEnforced: z.boolean(),
    textReply: z.boolean(),
    unreadCounts: z.boolean().optional(),
    unsendMessage: z.boolean(),
    videoAttachments: z.boolean().optional()
});

export const zChannelConnection = z.object({
    accountSubject: z.string().nullish(),
    authGeneration: z.uuid(),
    authorizationState: zAuthorizationState,
    avatarUrl: z.string().nullish(),
    capabilities: zProviderCapabilities,
    changeRevision: z.int().optional(),
    channel: zChatChannel,
    configurationRevision: z.uuid(),
    connectionId: z.uuid(),
    connectionState: zConnectionState,
    createdAt: z.iso.datetime(),
    displayName: z.string(),
    enabled: z.boolean(),
    nativeAccountRef: z.string().nullish(),
    provider: zChatProviderKind,
    providerAccountId: z.string(),
    providerIntegrationRef: z.string(),
    updatedAt: z.iso.datetime(),
    workspaceId: z.uuid()
});

export const zChatConnectionsResponse = z.object({
    connections: z.array(zChannelConnection),
    unavailableProviders: z.array(zChatProviderKind).optional()
});

export const zReplyWindowState = z.enum([
    'unrestricted',
    'unknown',
    'open',
    'closed'
]);

export const zReplyWindow = z.object({
    expiresAtMs: z.int().nullish(),
    state: zReplyWindowState
});

export const zChatConnectionMessagesResponse = z.object({
    hasMore: z.boolean(),
    historyEpoch: z.string().nullish(),
    items: z.array(zChatMessage),
    nextCursor: z.string().nullish(),
    replyWindow: zReplyWindow.nullish()
});

export const zSocialInboxChannelUpdateRequest = z.strictObject({
    accountIds: z.array(z.string()).nullish(),
    channel: zSocialInboxChannel,
    enabled: z.boolean().nullish(),
    revision: z.string()
});

export const zSocialInboxConfigurationUpdate = z.strictObject({
    accountIds: z.array(z.string()),
    revision: z.string()
});

export const zSocialInboxConversation = z.object({
    accountId: z.string(),
    accountUsername: z.string().nullish(),
    archived: z.boolean(),
    channel: zSocialInboxChannel,
    id: z.string(),
    name: z.string(),
    participantId: z.string().nullish(),
    participantPicture: z.string().nullish(),
    participantUsername: z.string().nullish(),
    preview: z.string(),
    unread: z.boolean(),
    unreadCount: z.int().gte(0).nullish(),
    updatedAt: z.string()
});

export const zSocialInboxList = z.object({
    accounts: z.array(zSocialInboxAccount),
    conversations: z.array(zSocialInboxConversation),
    failedAccountIds: z.array(z.string()),
    nextCursor: z.string().nullish(),
    truncated: z.boolean(),
    webhookChangeToken: z.string().nullish()
});

export const zSocialInboxMessage = z.object({
    deliveryStatus: z.string().nullish(),
    id: z.string(),
    outgoing: z.boolean(),
    sentAt: z.string().nullish(),
    text: z.string()
});

export const zSocialInboxMessageQuery = z.strictObject({
    accountId: z.string(),
    conversationId: z.string(),
    cursor: z.string().nullish()
});

export const zSocialInboxMessages = z.object({
    messages: z.array(zSocialInboxMessage),
    nextCursor: z.string().nullish()
});

export const zSocialInboxPageQuery = z.object({
    accountId: z.string().nullish(),
    archived: z.boolean().nullish(),
    cursor: z.string().nullish()
});

export const zSocialInboxReplyRequest = z.strictObject({
    accountId: z.string(),
    conversationId: z.string(),
    idempotencyKey: z.string(),
    text: z.string()
});

export const zSocialInboxReplyResponse = z.object({
    conversationId: z.string(),
    messageId: z.string().nullish()
});

export const zSocialInboxWebhookStatus = z.object({
    changeToken: z.string(),
    configured: z.boolean(),
    lastEventAt: z.string().nullish(),
    lastTestAt: z.string().nullish()
});

export const zChatDownloadQuery = z.object({
    connectionId: z.uuid(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    id: z.uuid()
});

export const zChatUploadQuery = z.object({
    connectionId: z.uuid(),
    authGeneration: z.uuid(),
    configurationRevision: z.uuid(),
    externalThreadKey: z.string(),
    filename: z.string()
});

export const zPostConnectionChangesBody = zChatChangeRequest;

export const zPostConnectionConversationsBody = zChatConnectionConversationsRequest;

export const zPostConnectionMarkReadBody = zNativeWebsiteMarkReadRequest;

export const zPostConnectionMessagesBody = zChatConnectionMessagesRequest;

export const zPutNativeWebsiteConnectionBody = zNativeWebsiteConnectionUpdateRequest;

export const zPostNativeWebsiteMarkReadBody = zNativeWebsiteMarkReadRequest;

export const zPostConnectionParticipantBody = zChatParticipantRequest;

export const zPostConnectionSendBody = zChatConnectionSendRequest;

export const zPostConnectionSendIntentBody = zChatSendIntentQuery;

export const zPostConnectionResolveSendIntentBody = zChatResolveSendIntentRequest;

export const zPostConnectionStarBody = zChatConnectionStarRequest;

export const zGetConnectionCapabilitiesPath = z.object({
    connection_id: z.uuid()
});

export const zSocialInboxConfigurationUpdateBody = zSocialInboxConfigurationUpdate;

export const zSocialInboxChannelUpdateBody = zSocialInboxChannelUpdateRequest;

export const zSocialInboxMessagesReadBody = zSocialInboxMessageQuery;

export const zSocialInboxPageReadBody = zSocialInboxPageQuery;

export const zSocialInboxReplyBody = zSocialInboxReplyRequest;
