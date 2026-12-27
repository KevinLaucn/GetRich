// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zCodexRateLimitWindow = z.object({
    resetsAt: z.iso.datetime().nullish(),
    usedPercent: z.number(),
    windowLabel: z.string(),
    windowMinutes: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish()
});

export const zCodexUsageResponse = z.object({
    available: z.boolean(),
    message: z.string().nullish(),
    planType: z.string().nullish(),
    windows: z.array(zCodexRateLimitWindow).optional()
});

export const zEmptyObject = z.record(z.string(), z.never());

export const zMailContact = z.object({
    email: z.string(),
    name: z.string()
});

export const zMailTrackingState = z.enum(['opened', 'pending']);

export const zMailThread = z.object({
    conversationId: z.string().nullish(),
    count: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    customSubject: z.string().nullish(),
    hasAttachments: z.boolean(),
    id: z.string(),
    isMerged: z.boolean().nullish(),
    participants: z.array(zMailContact),
    providerThreadCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }).nullish(),
    representativeFrom: z.array(zMailContact).nullish(),
    representativeTo: z.array(zMailContact).nullish(),
    snippet: z.string(),
    starred: z.boolean(),
    subject: z.string(),
    timestamp: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    tracking: zMailTrackingState.nullish(),
    trackingOpenedAt: z.string().nullish(),
    unread: z.boolean()
});

export const zMailTranslationProvider = z.enum(['google', 'ai']);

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
    maxContextTokens: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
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

export const zShippingCustomsDeclaration = z.object({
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
    durationMs: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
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
