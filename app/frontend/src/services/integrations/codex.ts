import type {
  AgentModelsResponse,
  AgentPreferences,
  AgentPreferencesPatch,
  CodexLoginMode,
  CodexLoginStartResponse,
  CodexStatusResponse,
  CodexTestResponse,
  CodexUsageResponse,
  IntegrationToggleResponse,
} from '@/generated/api';
import { requestAccountOperation } from '@/services/http-client';

export type {
  AgentModelsResponse,
  AgentPreferences,
  AgentPreferencesPatch,
  CodexLoginMode,
  CodexLoginStartResponse,
  CodexStatusResponse,
  CodexTestResponse,
  CodexUsageResponse,
};

export async function readCodexStatus(): Promise<CodexStatusResponse> {
  return requestAccountOperation('codexStatus', {});
}

export async function startCodexLogin(
  mode?: CodexLoginMode,
): Promise<CodexLoginStartResponse> {
  return requestAccountOperation('codexLoginStart', {
    body: { mode },
  });
}

export async function cancelCodexLogin(
  loginId?: string,
): Promise<CodexTestResponse> {
  return requestAccountOperation('codexLoginCancel', {
    body: { loginId },
  });
}

export async function logoutCodexAccount(): Promise<CodexTestResponse> {
  return requestAccountOperation('codexLogout', {});
}

export async function testCodexConnection(): Promise<CodexTestResponse> {
  return requestAccountOperation('codexTest', {});
}

export async function readCodexModels(): Promise<AgentModelsResponse> {
  return requestAccountOperation('codexModels', {});
}

export async function readCodexUsage(): Promise<CodexUsageResponse> {
  return requestAccountOperation('codexUsage', {});
}

export async function updateCodexAgentPreferences(
  body: AgentPreferencesPatch,
): Promise<AgentPreferences> {
  return requestAccountOperation('agentPreferencesUpdate', { body });
}

export async function setCodexIntegrationEnabled(
  enabled: boolean,
  revision?: string,
): Promise<IntegrationToggleResponse> {
  return requestAccountOperation('integrationSetEnabled', {
    path: { provider: 'openai-codex' },
    body: { enabled, revision },
  });
}
