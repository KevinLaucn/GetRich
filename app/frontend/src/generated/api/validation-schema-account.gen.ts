// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zChatAttachmentMeta, zChatInteraction, zEmptyObject, zMailTranslationProvider, zMessageDeliveryStatus, zShippingCustomsDeclaration, zShippingDimensionUnit, zShippingEnvironment, zShippingWeightUnit } from './validation-schema-common.gen.ts';
import { zForegroundMailEvent, zWorkspaceNotificationEvent } from './validation-schema-core.gen.ts';

export const zBlockedSender = z.strictObject({
    blockedAt: z.string().max(64).optional(),
    email: z.string().max(254).regex(/@/),
    name: z.string().max(128).optional()
});

export const zLabelEntityType = z.enum([
    'mail_thread',
    'chat_conversation',
    'customer',
    'contact',
    'task'
]);

export const zNotificationClaimRequest = z.strictObject({
    accept: z.boolean(),
    receipt: z.uuid()
});

export const zNotificationClient = z.enum([
    'foreground',
    'windows',
    'browser'
]);

export const zNotificationWaitRequest = z.strictObject({
    surface: zNotificationClient,
    timeZone: z.string().min(1).max(80).regex(/^[A-Za-z0-9_+\/-]+$/)
});

export const zPushAckRequest = z.strictObject({
    receipt: z.string().regex(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/)
});

export const zPushAckResponse = z.strictObject({
    accepted: z.boolean()
});

export const zPushStatusResponse = z.strictObject({
    endpointHash: z.string().nullable(),
    publicKey: z.string()
});

export const zPushSubscriptionKeys = z.strictObject({
    auth: z.string(),
    p256dh: z.string()
});

export const zPushSubscription = z.strictObject({
    endpoint: z.string().max(2048),
    expirationTime: z.number().nullish(),
    keys: zPushSubscriptionKeys
});

export const zPushSubscribeRequest = z.strictObject({
    subscription: zPushSubscription,
    timeZone: z.string().max(128).optional()
});

export const zPushTestRequest = z.strictObject({
    testId: z.string().regex(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/)
});

export const zPushTestResponse = z.strictObject({
    result: z.string()
});

export const zRemoteImagesMode = z.enum([
    'manual',
    'always',
    'never'
]);

export const zReplyMode = z.enum(['reply', 'replyAll']);

export const zMailPreferences = z.strictObject({
    browserNotificationsEnabled: z.boolean(),
    chatNotificationsEnabled: z.boolean().optional(),
    mailAutoArchiveOnSend: z.boolean(),
    mailBlockTrackersEnabled: z.boolean(),
    mailBlockedSenders: z.array(zBlockedSender).max(500),
    mailDefaultReplyMode: zReplyMode,
    mailDefaultSendAccount: z.string().max(128).regex(/\S/),
    mailNotificationPreview: z.boolean(),
    mailNotificationScope: z.string().max(128).regex(/\S/),
    mailNotificationSound: z.boolean(),
    mailNotificationsEnabled: z.boolean(),
    mailOpenTrackingEnabled: z.boolean(),
    mailRemoteImagesEnabled: z.boolean(),
    mailRemoteImagesMode: zRemoteImagesMode,
    mailUndoSendSeconds: z.int().gte(0).lte(10),
    quietHoursEnabled: z.boolean(),
    quietHoursEnd: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    quietHoursStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    taskNotificationsEnabled: z.boolean().optional()
});

export const zMailPreferencesPatch = z.strictObject({
    browserNotificationsEnabled: z.boolean().optional(),
    chatNotificationsEnabled: z.boolean().optional(),
    mailAutoArchiveOnSend: z.boolean().optional(),
    mailBlockTrackersEnabled: z.boolean().optional(),
    mailBlockedSenders: z.array(zBlockedSender).max(500).optional(),
    mailDefaultReplyMode: zReplyMode.optional(),
    mailDefaultSendAccount: z.string().max(128).regex(/\S/).optional(),
    mailNotificationPreview: z.boolean().optional(),
    mailNotificationScope: z.string().max(128).regex(/\S/).optional(),
    mailNotificationSound: z.boolean().optional(),
    mailNotificationsEnabled: z.boolean().optional(),
    mailOpenTrackingEnabled: z.boolean().optional(),
    mailRemoteImagesEnabled: z.boolean().optional(),
    mailRemoteImagesMode: zRemoteImagesMode.optional(),
    mailUndoSendSeconds: z.int().gte(0).lte(10).optional(),
    quietHoursEnabled: z.boolean().optional(),
    quietHoursEnd: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
    quietHoursStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
    taskNotificationsEnabled: z.boolean().optional()
});

export const zSessionResponse = z.strictObject({
    email: z.string(),
    isSuperAdmin: z.boolean(),
    vaultwardenOrigin: z.string().nullish()
});

export const zShippingToolProvider = z.object({
    carrierName: z.string(),
    environment: zShippingEnvironment,
    providerId: z.string()
});

export const zShippingToolQuoteRequest = z.strictObject({
    customsDeclaration: zShippingCustomsDeclaration.nullish(),
    destinationCity: z.string().nullish(),
    destinationCountry: z.string(),
    destinationPostalCode: z.string().nullish(),
    destinationStateProvince: z.string().nullish(),
    dimensionUnit: zShippingDimensionUnit.nullish(),
    forceRefresh: z.boolean().optional(),
    height: z.number().nullish(),
    length: z.number().nullish(),
    providers: z.array(z.string()).nullish(),
    shipDate: z.string().nullish(),
    weight: z.number(),
    weightUnit: zShippingWeightUnit.nullish(),
    width: z.number().nullish()
});

export const zSystemCapabilitiesResponse = z.strictObject({
    accountApiEnabled: z.boolean(),
    apiVersion: z.string(),
    capabilities: z.array(z.string()),
    mailEnabled: z.boolean(),
    minDesktopVersion: z.string(),
    recommendedDesktopVersion: z.string(),
    serverVersion: z.string()
});

export const zTextTranslationRequest = z.strictObject({
    text: z.string()
});

export const zTextTranslationResponse = z.object({
    provider: zMailTranslationProvider,
    targetLanguage: z.string(),
    translatedText: z.string()
});

export const zToolsSettingsResponse = z.object({
    available: z.boolean(),
    availableProviders: z.array(zShippingToolProvider),
    canManage: z.boolean(),
    effectiveEnabled: z.boolean(),
    enabled: z.boolean(),
    originCity: z.string().nullish(),
    originCountry: z.string().nullish(),
    originPostalCode: z.string().nullish(),
    originStateProvince: z.string().nullish(),
    revision: z.string().nullish()
});

export const zToolsSettingsUpdateRequest = z.strictObject({
    enabled: z.boolean(),
    originCity: z.string().nullish(),
    originCountry: z.string().nullish(),
    originPostalCode: z.string().nullish(),
    originStateProvince: z.string().nullish(),
    revision: z.string().nullish()
});

export const zVisitorRead = z.strictObject({
    seenMessageId: z.uuid()
});

export const zWebsiteHeartbeatRequest = z.object({
    presence: z.string()
});

export const zWebsitePublicMessage = z.object({
    attachments: z.array(zChatAttachmentMeta).optional(),
    deliveryStatus: zMessageDeliveryStatus.optional(),
    id: z.uuid(),
    interaction: zChatInteraction.nullish(),
    senderKind: z.string(),
    sentAt: z.string(),
    text: z.string()
});

export const zWebsiteMessagesResponse = z.object({
    conversationId: z.uuid().nullish(),
    displayNumber: z.int().nullish(),
    hasMore: z.boolean(),
    messages: z.array(zWebsitePublicMessage),
    nextCursor: z.string().nullish()
});

export const zWebsiteSendMessageRequest = z.object({
    attachmentId: z.uuid().nullish(),
    idempotencyKey: z.string(),
    interaction: zChatInteraction.nullish(),
    text: z.string()
});

export const zWebsiteSessionRequest = z.object({
    existingToken: z.string().nullish(),
    visitorName: z.string().nullish()
});

export const zWebsiteSessionResponse = z.object({
    attachmentMaxBytes: z.int().gte(0).optional(),
    connectionId: z.uuid(),
    conversationId: z.uuid().nullish(),
    displayNumber: z.int().nullish(),
    visitorToken: z.string()
});

export const zWorkspaceLabelAssignmentSetRequest = z.strictObject({
    entityRef: z.string(),
    entityType: zLabelEntityType,
    labelIds: z.array(z.string())
});

export const zWorkspaceLabelAssignmentsItem = z.strictObject({
    entityRef: z.string(),
    labelIds: z.array(z.string())
});

export const zWorkspaceLabelAssignmentsResponse = z.strictObject({
    items: z.array(zWorkspaceLabelAssignmentsItem)
});

export const zWorkspaceLabelCreateRequest = z.strictObject({
    colorToken: z.string().nullish(),
    name: z.string()
});

export const zWorkspaceLabelDto = z.strictObject({
    code: z.string(),
    colorToken: z.string(),
    id: z.string(),
    isPreset: z.boolean(),
    name: z.string(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWorkspaceLabelListResponse = z.strictObject({
    items: z.array(zWorkspaceLabelDto)
});

export const zWorkspaceLabelReorderRequest = z.strictObject({
    ids: z.array(z.string())
});

export const zWorkspaceLabelUpdateRequest = z.strictObject({
    colorToken: z.string().nullish(),
    name: z.string().nullish(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zForegroundNotificationItem = z.union([
    zForegroundMailEvent,
    zWorkspaceNotificationEvent
]);

export const zNotificationWaitResponse = z.strictObject({
    event: zWorkspaceNotificationEvent.nullish()
});

export const zLoginRequestWritable = z.strictObject({
    email: z.string().max(254).regex(/^[^@\s]+@[^@\s]+$/),
    password: z.string().min(1).max(128)
});

export const zWorkspaceCreateLabelBody = zWorkspaceLabelCreateRequest;

export const zWorkspaceListLabelAssignmentsQuery = z.object({
    entityType: z.string(),
    entityRefs: z.string()
});

export const zWorkspaceSetLabelAssignmentsBody = zWorkspaceLabelAssignmentSetRequest;

export const zWorkspaceReorderLabelsBody = zWorkspaceLabelReorderRequest;

export const zWorkspaceDeleteLabelPath = z.object({
    id: z.string()
});

export const zWorkspaceUpdateLabelBody = zWorkspaceLabelUpdateRequest;

export const zWorkspaceUpdateLabelPath = z.object({
    id: z.string()
});

export const zAccountLoginBody = zLoginRequestWritable;

export const zAccountLogoutBody = zEmptyObject.nullable();

export const zPreferencesUpdateBody = zMailPreferencesPatch;

export const zPushSubscribeBody = zPushSubscribeRequest;

export const zPushForegroundQuery = z.object({
    signalsOnly: z.boolean().optional()
});

export const zPushAckBody = zPushAckRequest;

export const zPushTestBody = zPushTestRequest;

export const zNotificationClaimBody = zNotificationClaimRequest;

export const zNotificationWaitBody = zNotificationWaitRequest;

export const zToolsSettingsUpdateBody = zToolsSettingsUpdateRequest;

export const zShippingToolQuoteRatesBody = zShippingToolQuoteRequest;

export const zTranslationTextRunBody = zTextTranslationRequest;

export const zWebsiteChatDownloadQuery = z.object({
    id: z.uuid()
});

export const zWebsiteChatUploadQuery = z.object({
    filename: z.string()
});

export const zPostWebsiteHeartbeatBody = zWebsiteHeartbeatRequest;

export const zPostWebsiteMarkReadBody = zVisitorRead;

export const zGetWebsiteMessagesQuery = z.object({
    cursor: z.string().optional(),
    limit: z.int().gte(0).optional()
});

export const zPostWebsiteMessageBody = zWebsiteSendMessageRequest;

export const zPostWebsiteSessionBody = zWebsiteSessionRequest;
