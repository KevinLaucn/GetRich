// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zChatAttachmentMeta = z.object({
    byteSize: z.int().gte(0).nullish(),
    filename: z.string(),
    height: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    id: z.string(),
    mediaType: z.string(),
    thumbnailUrl: z.string().nullish(),
    url: z.string().nullish(),
    width: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish()
});

export const zChatQuickReply = z.strictObject({
    payload: z.string(),
    title: z.string()
});

export const zChatInteraction = z.strictObject({
    quickReplies: z.array(zChatQuickReply).optional(),
    quickReplyPayload: z.string().nullish(),
    replyToExternalMessageId: z.string().nullish()
});

export const zCodexRateLimitWindow = z.object({
    resetsAt: z.iso.datetime().nullish(),
    usedPercent: z.number(),
    windowLabel: z.string(),
    windowMinutes: z.int().nullish()
});

export const zCodexUsageResponse = z.object({
    available: z.boolean(),
    message: z.string().nullish(),
    planType: z.string().nullish(),
    windows: z.array(zCodexRateLimitWindow).optional()
});

export const zEmptyObject = z.record(z.string(), z.never());

export const zIntegrationCredentialRevealResponse = z.object({
    value: z.string()
});

export const zMailContact = z.strictObject({
    email: z.string(),
    name: z.string()
});

export const zMailTrackingState = z.enum(['opened', 'pending']);

export const zMailThread = z.strictObject({
    conversationId: z.string().nullish(),
    count: z.int().gte(0).nullable(),
    customSubject: z.string().nullish(),
    hasAttachments: z.boolean(),
    id: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    isMerged: z.boolean().nullish(),
    originalThreadIds: z.array(z.string()).optional(),
    participants: z.array(zMailContact).max(8),
    providerThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    representativeFrom: z.array(zMailContact).max(8).optional(),
    representativeTo: z.array(zMailContact).max(8).optional(),
    snippet: z.string(),
    starred: z.boolean(),
    subject: z.string(),
    timestamp: z.int().gte(0).nullable(),
    tracking: zMailTrackingState.nullish(),
    trackingMessageId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    trackingOpenedAt: z.string().nullish(),
    unread: z.boolean()
});

export const zMailTranslationProvider = z.enum(['google', 'ai']);

export const zMessageDeliveryStatus = z.enum([
    'pending',
    'sending',
    'accepted',
    'sent',
    'delivered',
    'read',
    'failed',
    'unknown'
]);

export const zProviderHealthState = z.enum([
    'not_installed',
    'disconnected',
    'authorizing',
    'connected',
    'disabled',
    'auth_expired',
    'quota_exhausted',
    'model_unavailable',
    'runtime_error'
]);

export const zReasoningEffort = z.enum([
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh'
]);

export const zAgentPreferences = z.object({
    defaultModelId: z.string().nullish(),
    defaultProviderId: z.string().nullish(),
    defaultReasoningEffort: zReasoningEffort.nullish(),
    updatedAt: z.iso.datetime()
});

export const zModelCapabilities = z.object({
    maxContextTokens: z.int().gte(0).nullish(),
    nativeSessions: z.boolean(),
    reasoning: z.boolean(),
    streaming: z.boolean(),
    structuredOutput: z.boolean(),
    supportedReasoningLevels: z.array(zReasoningEffort).optional(),
    tools: z.boolean(),
    usageReporting: z.boolean(),
    vision: z.boolean()
});

export const zAiModel = z.object({
    available: z.boolean(),
    capabilities: zModelCapabilities,
    description: z.string().nullish(),
    displayName: z.string(),
    isDefault: z.boolean(),
    modelId: z.string(),
    providerId: z.string()
});

export const zAgentModelsResponse = z.object({
    items: z.array(zAiModel)
});

export const zShippingDimensionUnit = z.enum(['cm', 'in']);

export const zShippingDutiesPayer = z.enum(['sender', 'recipient']);

export const zShippingCustomsDeclaration = z.strictObject({
    countryOfManufacture: z.string(),
    declaredCurrency: z.string(),
    declaredValue: z.number(),
    description: z.string(),
    dutiesPayer: zShippingDutiesPayer,
    netWeightKg: z.number(),
    quantity: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zShippingEnvironment = z.enum(['sandbox', 'production']);

export const zShippingFeeBreakdown = z.object({
    amount: z.string().nullish(),
    currency: z.string().nullish(),
    label: z.string()
});

export const zShippingQuoteOption = z.object({
    billedWeight: z.string().nullish(),
    billedWeightUnit: z.string().nullish(),
    carrierName: z.string(),
    currency: z.string().nullish(),
    deliveryDate: z.string().nullish(),
    isSandbox: z.boolean(),
    providerId: z.string(),
    rateKind: z.string(),
    serviceCode: z.string().nullish(),
    serviceName: z.string(),
    surcharges: z.array(zShippingFeeBreakdown),
    totalAmount: z.string().nullish(),
    transitDays: z.string().nullish()
});

export const zShippingCarrierQuoteOutcome = z.object({
    carrierName: z.string(),
    durationMs: z.int().gte(0),
    error: z.string().nullish(),
    providerId: z.string(),
    quotes: z.array(zShippingQuoteOption),
    success: z.boolean(),
    warning: z.string().nullish()
});

export const zShippingQuoteSnapshot = z.object({
    capturedAt: z.string(),
    expiresAt: z.string(),
    hit: z.boolean()
});

export const zShippingRateQuoteResponse = z.object({
    carriers: z.array(zShippingCarrierQuoteOutcome),
    snapshot: zShippingQuoteSnapshot.nullish()
});

export const zShippingWeightUnit = z.enum(['kg', 'lb']);
