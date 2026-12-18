import type {
  AgentEvent,
  AgentMessageListResponse,
  AgentModelsResponse,
  AgentPreferences,
  AgentPreferencesPatch,
  AgentProvidersResponse,
  AgentSessionListResponse,
  AgentSessionRecord,
  AgentUsageSummaryResponse,
  CancelAgentRunResponse,
  CreateAgentSessionRequest,
  StartAgentRunRequest,
} from '@/generated/api';
import { requestAccountOperation, requestAgentRunStream } from '@/services/http-client';
import { consumeAgentSseFrames } from './sse-parser';

export { consumeAgentSseFrames };

export type {
  AgentEvent,
  AgentMessageListResponse,
  AgentModelsResponse,
  AgentPreferences,
  AgentPreferencesPatch,
  AgentProvidersResponse,
  AgentSessionListResponse,
  AgentSessionRecord,
  AgentUsageSummaryResponse,
  CancelAgentRunResponse,
  CreateAgentSessionRequest,
  StartAgentRunRequest,
};

export async function listAgentProviders(): Promise<AgentProvidersResponse> {
  return requestAccountOperation('agentProvidersList', {});
}

export async function listAgentModels(providerId?: string): Promise<AgentModelsResponse> {
  return requestAccountOperation('agentModelsList', {
    query: providerId ? { providerId } : undefined,
  });
}

export async function readAgentPreferences(): Promise<AgentPreferences> {
  return requestAccountOperation('agentPreferencesRead', {});
}

export async function updateAgentPreferences(
  body: AgentPreferencesPatch,
): Promise<AgentPreferences> {
  return requestAccountOperation('agentPreferencesUpdate', { body });
}

export async function listAgentSessions(limit = 40): Promise<AgentSessionListResponse> {
  return requestAccountOperation('agentSessionsList', { query: { limit } });
}

export async function createAgentSession(
  body: CreateAgentSessionRequest,
): Promise<AgentSessionRecord> {
  return requestAccountOperation('agentSessionsCreate', { body });
}

export async function getAgentSession(sessionId: string): Promise<AgentSessionRecord> {
  return requestAccountOperation('agentSessionsGet', { path: { sessionId } });
}

export async function deleteAgentSession(
  sessionId: string,
): Promise<CancelAgentRunResponse> {
  return requestAccountOperation('agentSessionsDelete', { path: { sessionId } });
}

export async function listAgentMessages(
  sessionId: string,
  limit = 100,
  cursor?: string,
): Promise<AgentMessageListResponse> {
  return requestAccountOperation('agentMessagesList', {
    path: { sessionId },
    query: { limit, ...(cursor ? { cursor } : {}) },
  });
}

export async function cancelAgentRun(runId: string): Promise<CancelAgentRunResponse> {
  return requestAccountOperation('agentRunsCancel', { path: { runId } });
}

export async function readAgentUsage(): Promise<AgentUsageSummaryResponse> {
  return requestAccountOperation('agentUsageRead', {});
}

export async function streamAgentRun(
  body: StartAgentRunRequest,
  onEvent: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await requestAgentRunStream(body, signal);
  if (!response.body) {
    throw new Error('SSE 响应体不可用');
  }
  await consumeAgentSseFrames(response.body, onEvent, signal);
}
