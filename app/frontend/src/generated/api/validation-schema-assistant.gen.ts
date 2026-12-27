// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zCodexUsageResponse, zProviderHealthState, zReasoningEffort } from './validation-schema-common.gen.ts';

export const zAgentErrorInfo = z.object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean()
});

export const zAgentMessageRole = z.enum([
    'system',
    'user',
    'assistant'
]);

export const zAgentRunStatus = z.enum([
    'queued',
    'starting',
    'running',
    'streaming',
    'completed',
    'cancelled',
    'failed',
    'interrupted'
]);

export const zCancelAgentRunResponse = z.object({
    cancelled: z.boolean(),
    runId: z.uuid(),
    status: zAgentRunStatus
});

export const zAgentUsageSummaryResponse = z.object({
    codexUsage: zCodexUsageResponse.nullish(),
    completedRuns: z.int(),
    totalCachedTokens: z.int(),
    totalInputTokens: z.int(),
    totalOutputTokens: z.int(),
    totalRuns: z.int()
});

export const zProviderHealth = z.object({
    checkedAt: z.iso.datetime(),
    displayName: z.string(),
    enabled: z.boolean(),
    message: z.string().nullish(),
    providerId: z.string(),
    runtimeVersion: z.string().nullish(),
    state: zProviderHealthState,
    supportsAccountAuth: z.boolean(),
    supportsUsage: z.boolean()
});

export const zAgentProvidersResponse = z.object({
    items: z.array(zProviderHealth)
});

export const zAgentPreferencesPatch = z.object({
    defaultModelId: z.string().nullish(),
    defaultProviderId: z.string().nullish(),
    defaultReasoningEffort: zReasoningEffort.nullish()
});

export const zAgentSessionRecord = z.object({
    createdAt: z.iso.datetime(),
    id: z.uuid(),
    messageCount: z.int(),
    modelId: z.string(),
    providerId: z.string(),
    purpose: z.string(),
    reasoningEffort: zReasoningEffort.nullish(),
    routeContext: z.string().nullish(),
    title: z.string(),
    updatedAt: z.iso.datetime()
});

export const zAgentSessionListResponse = z.object({
    items: z.array(zAgentSessionRecord),
    nextCursor: z.string().nullish()
});

export const zCreateAgentSessionRequest = z.object({
    modelId: z.string().nullish(),
    providerId: z.string().nullish(),
    purpose: z.string().nullish(),
    reasoningEffort: zReasoningEffort.nullish(),
    routeContext: z.string().nullish(),
    title: z.string().nullish()
});

export const zStartAgentRunRequest = z.object({
    clientRequestId: z.string().nullish(),
    modelId: z.string().nullish(),
    pageContextSummary: z.string().nullish(),
    prompt: z.string(),
    providerId: z.string().nullish(),
    purpose: z.string().nullish(),
    reasoningEffort: zReasoningEffort.nullish(),
    routeContext: z.string().nullish(),
    sessionId: z.uuid().nullish()
});

export const zUsageInfo = z.object({
    cachedTokens: z.int().nullish(),
    inputTokens: z.int().nullish(),
    outputTokens: z.int().nullish()
});

export const zAgentEvent = z.union([
    z.object({
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['started'])
    }),
    z.object({
        label: z.string(),
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['processing'])
    }),
    z.object({
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        text: z.string(),
        timestamp: z.iso.datetime(),
        type: z.enum(['text_delta'])
    }),
    z.object({
        messageId: z.uuid(),
        name: z.string(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['tool_started'])
    }),
    z.object({
        messageId: z.uuid(),
        name: z.string(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['tool_completed'])
    }),
    z.object({
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['usage_updated']),
        usage: zUsageInfo
    }),
    z.object({
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['completed'])
    }),
    z.object({
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['cancelled'])
    }),
    z.object({
        error: zAgentErrorInfo,
        messageId: z.uuid(),
        runId: z.uuid(),
        sequence: z.int(),
        sessionId: z.uuid(),
        timestamp: z.iso.datetime(),
        type: z.enum(['failed'])
    })
]);

export const zAgentMessageRecord = z.object({
    content: z.string(),
    createdAt: z.iso.datetime(),
    errorCode: z.string().nullish(),
    errorMessage: z.string().nullish(),
    id: z.uuid(),
    modelId: z.string().nullish(),
    providerId: z.string().nullish(),
    role: zAgentMessageRole,
    sequence: z.int(),
    sessionId: z.uuid(),
    status: zAgentRunStatus,
    updatedAt: z.iso.datetime(),
    usage: zUsageInfo.nullish()
});

export const zAgentMessageListResponse = z.object({
    hasMore: z.boolean(),
    items: z.array(zAgentMessageRecord),
    nextCursor: z.string().nullish()
});

export const zAgentModelsListQuery = z.object({
    providerId: z.string().nullish()
});

export const zAgentPreferencesUpdateBody = zAgentPreferencesPatch;

export const zAgentRunsStreamBody = zStartAgentRunRequest;

export const zAgentRunsCancelPath = z.object({
    runId: z.string()
});

export const zAgentSessionsListQuery = z.object({
    cursor: z.string().nullish(),
    limit: z.int().nullish()
});

export const zAgentSessionsCreateBody = zCreateAgentSessionRequest;

export const zAgentSessionsDeletePath = z.object({
    sessionId: z.string()
});

export const zAgentSessionsGetPath = z.object({
    sessionId: z.string()
});

export const zAgentMessagesListPath = z.object({
    sessionId: z.string()
});

export const zAgentMessagesListQuery = z.object({
    cursor: z.string().nullish(),
    limit: z.int().nullish()
});
