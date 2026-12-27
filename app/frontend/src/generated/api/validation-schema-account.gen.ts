// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zEmptyObject, zMailTranslationProvider, zShippingCustomsDeclaration, zShippingDimensionUnit, zShippingEnvironment, zShippingRateQuoteResponse, zShippingWeightUnit } from './validation-schema-common.gen.ts';

export const zBlockedSender = z.object({
    blockedAt: z.string().nullish(),
    email: z.string(),
    name: z.string().nullish()
});

export const zForegroundMailEvent = z.object({
    account: z.string(),
    description: z.string(),
    id: z.string(),
    path: z.string(),
    receipt: z.string(),
    subtitle: z.string(),
    title: z.string()
});

export const zLabelEntityType = z.enum([
    'mail_thread',
    'chat_conversation',
    'customer',
    'contact',
    'task'
]);

export const zLoginRequest = z.object({
    email: z.string(),
    password: z.string()
});

export const zPushAckRequest = z.object({
    receipt: z.string()
});

export const zPushAckResponse = z.object({
    accepted: z.boolean()
});

export const zPushStatusResponse = z.object({
    endpointHash: z.string().nullish(),
    publicKey: z.string()
});

export const zPushSubscriptionKeys = z.object({
    auth: z.string(),
    p256dh: z.string()
});

export const zPushSubscription = z.object({
    endpoint: z.string(),
    expirationTime: z.number().nullish(),
    keys: zPushSubscriptionKeys
});

export const zPushSubscribeRequest = z.object({
    subscription: zPushSubscription,
    timeZone: z.string().nullish()
});

export const zPushTestRequest = z.object({
    testId: z.string()
});

export const zPushTestResponse = z.object({
    result: z.string()
});

export const zRemoteImagesMode = z.enum([
    'manual',
    'always',
    'never'
]);

export const zReplyMode = z.enum(['reply', 'replyAll']);

export const zMailPreferences = z.object({
    browserNotificationsEnabled: z.boolean(),
    chatNotificationsEnabled: z.boolean().optional(),
    mailAutoArchiveOnSend: z.boolean(),
    mailBlockTrackersEnabled: z.boolean(),
    mailBlockedSenders: z.array(zBlockedSender),
    mailDefaultReplyMode: zReplyMode,
    mailDefaultSendAccount: z.string(),
    mailNotificationPreview: z.boolean(),
    mailNotificationScope: z.string(),
    mailNotificationSound: z.boolean(),
    mailNotificationsEnabled: z.boolean(),
    mailOpenTrackingEnabled: z.boolean(),
    mailRemoteImagesEnabled: z.boolean(),
    mailRemoteImagesMode: zRemoteImagesMode,
    mailUndoSendSeconds: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    quietHoursEnabled: z.boolean(),
    quietHoursEnd: z.string(),
    quietHoursStart: z.string(),
    taskNotificationsEnabled: z.boolean().optional()
});

export const zMailPreferencesPatch = z.object({
    browserNotificationsEnabled: z.boolean().nullish(),
    chatNotificationsEnabled: z.boolean().nullish(),
    mailAutoArchiveOnSend: z.boolean().nullish(),
    mailBlockTrackersEnabled: z.boolean().nullish(),
    mailBlockedSenders: z.array(zBlockedSender).nullish(),
    mailDefaultReplyMode: zReplyMode.nullish(),
    mailDefaultSendAccount: z.string().nullish(),
    mailNotificationPreview: z.boolean().nullish(),
    mailNotificationScope: z.string().nullish(),
    mailNotificationSound: z.boolean().nullish(),
    mailNotificationsEnabled: z.boolean().nullish(),
    mailOpenTrackingEnabled: z.boolean().nullish(),
    mailRemoteImagesEnabled: z.boolean().nullish(),
    mailRemoteImagesMode: zRemoteImagesMode.nullish(),
    mailUndoSendSeconds: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    quietHoursEnabled: z.boolean().nullish(),
    quietHoursEnd: z.string().nullish(),
    quietHoursStart: z.string().nullish(),
    taskNotificationsEnabled: z.boolean().nullish()
});

export const zSessionResponse = z.object({
    email: z.string(),
    isSuperAdmin: z.boolean(),
    vaultwardenOrigin: z.string().nullish()
});

export const zShippingToolProvider = z.object({
    carrierName: z.string(),
    environment: zShippingEnvironment,
    providerId: z.string()
});

export const zShippingToolQuoteRequest = z.object({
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

export const zSystemCapabilitiesResponse = z.object({
    accountApiEnabled: z.boolean(),
    apiVersion: z.string(),
    capabilities: z.array(z.string()),
    mailEnabled: z.boolean(),
    minDesktopVersion: z.string(),
    recommendedDesktopVersion: z.string(),
    serverVersion: z.string()
});

export const zTextTranslationRequest = z.object({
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

export const zToolsSettingsUpdateRequest = z.object({
    enabled: z.boolean(),
    originCity: z.string().nullish(),
    originCountry: z.string().nullish(),
    originPostalCode: z.string().nullish(),
    originStateProvince: z.string().nullish(),
    revision: z.string().nullish()
});

export const zWebsiteHeartbeatRequest = z.object({
    presence: z.string()
});

export const zWebsitePublicMessage = z.object({
    id: z.uuid(),
    senderKind: z.string(),
    sentAt: z.string(),
    text: z.string()
});

export const zWebsiteMessagesResponse = z.object({
    conversationId: z.uuid().nullish(),
    displayNumber: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    hasMore: z.boolean(),
    messages: z.array(zWebsitePublicMessage),
    nextCursor: z.string().nullish()
});

export const zWebsiteSendMessageRequest = z.object({
    idempotencyKey: z.string(),
    text: z.string()
});

export const zWebsiteSessionRequest = z.object({
    existingToken: z.string().nullish(),
    visitorName: z.string().nullish()
});

export const zWebsiteSessionResponse = z.object({
    connectionId: z.uuid(),
    conversationId: z.uuid().nullish(),
    displayNumber: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    visitorToken: z.string()
});

export const zWorkspaceLabelAssignmentSetRequest = z.object({
    entityRef: z.string(),
    entityType: zLabelEntityType,
    labelIds: z.array(z.string())
});

export const zWorkspaceLabelAssignmentsItem = z.object({
    entityRef: z.string(),
    labelIds: z.array(z.string())
});

export const zWorkspaceLabelAssignmentsResponse = z.object({
    items: z.array(zWorkspaceLabelAssignmentsItem)
});

export const zWorkspaceLabelCreateRequest = z.object({
    colorToken: z.string().nullish(),
    name: z.string()
});

export const zWorkspaceLabelDto = z.object({
    code: z.string(),
    colorToken: z.string(),
    id: z.string(),
    isPreset: z.boolean(),
    name: z.string(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWorkspaceLabelListResponse = z.object({
    items: z.array(zWorkspaceLabelDto)
});

export const zWorkspaceLabelReorderRequest = z.object({
    ids: z.array(z.string())
});

export const zWorkspaceLabelUpdateRequest = z.object({
    colorToken: z.string().nullish(),
    name: z.string().nullish(),
    sortOrder: z.int().min(-2147483648, { error: 'Invalid value: Expected int32 to be >= -2147483648' }).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zDesktopSessionRefreshResponse = zSessionResponse;

export const zWorkspaceListLabelsResponse = zWorkspaceLabelListResponse;

export const zWorkspaceCreateLabelBody = zWorkspaceLabelCreateRequest;

export const zWorkspaceCreateLabelResponse = zWorkspaceLabelDto;

export const zWorkspaceListLabelAssignmentsResponse = zWorkspaceLabelAssignmentsResponse;

export const zWorkspaceSetLabelAssignmentsBody = zWorkspaceLabelAssignmentSetRequest;

export const zWorkspaceSetLabelAssignmentsResponse = zWorkspaceLabelAssignmentsItem;

export const zWorkspaceReorderLabelsBody = zWorkspaceLabelReorderRequest;

export const zWorkspaceReorderLabelsResponse = zEmptyObject;

export const zWorkspaceDeleteLabelResponse = zEmptyObject;

export const zWorkspaceUpdateLabelBody = zWorkspaceLabelUpdateRequest;

export const zWorkspaceUpdateLabelResponse = zWorkspaceLabelDto;

export const zAccountLoginBody = zLoginRequest;

export const zAccountLoginResponse = zSessionResponse;

export const zAccountLogoutBody = zEmptyObject;

export const zAccountLogoutResponse = zEmptyObject;

export const zPreferencesReadResponse = zMailPreferences;

export const zPreferencesUpdateBody = zMailPreferencesPatch;

export const zPreferencesUpdateResponse = zMailPreferences;

export const zPushDeleteResponse = zEmptyObject;

export const zPushStatusResponse2 = zPushStatusResponse;

export const zPushSubscribeBody = zPushSubscribeRequest;

export const zPushSubscribeResponse = zEmptyObject;

export const zPushForegroundResponse = zForegroundMailEvent;

export const zPushAckBody = zPushAckRequest;

export const zPushAckResponse2 = zPushAckResponse;

export const zPushTestBody = zPushTestRequest;

export const zPushTestResponse2 = zPushTestResponse;

export const zAccountSessionResponse = zSessionResponse;

export const zToolsSettingsGetResponse = zToolsSettingsResponse;

export const zToolsSettingsUpdateBody = zToolsSettingsUpdateRequest;

export const zToolsSettingsUpdateResponse = zToolsSettingsResponse;

export const zShippingToolQuoteRatesBody = zShippingToolQuoteRequest;

export const zShippingToolQuoteRatesResponse = zShippingRateQuoteResponse;

export const zTranslationTextRunBody = zTextTranslationRequest;

export const zTranslationTextRunResponse = zTextTranslationResponse;

export const zPostWebsiteHeartbeatBody = zWebsiteHeartbeatRequest;

export const zPostWebsiteHeartbeatResponse = z.void();

export const zGetWebsiteMessagesResponse = zWebsiteMessagesResponse;

export const zPostWebsiteMessageBody = zWebsiteSendMessageRequest;

export const zPostWebsiteMessageResponse = zWebsitePublicMessage;

export const zPostWebsiteSessionBody = zWebsiteSessionRequest;

export const zPostWebsiteSessionResponse = zWebsiteSessionResponse;

export const zSystemCapabilitiesResponse2 = zSystemCapabilitiesResponse;
