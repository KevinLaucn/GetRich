import { useMutation, useQuery } from '@tanstack/react-query';
import {
  appQueryClient,
  cachePolicies,
  queryKeys,
} from '@/lib/query-client';
import {
  createAgentSession,
  deleteAgentSession,
  listAgentMessages,
  listAgentModels,
  listAgentProviders,
  listAgentSessions,
  readAgentPreferences,
  updateAgentPreferences,
  type AgentPreferencesPatch,
  type CreateAgentSessionRequest,
} from '@/services/agent';

export function useAgentProviders(scope: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agent.providers(scope),
    queryFn: () => listAgentProviders(),
    enabled,
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useAgentModels(
  scope: string,
  enabled: boolean,
  providerId?: string,
) {
  return useQuery({
    queryKey: queryKeys.agent.models(scope, providerId ?? ''),
    queryFn: () => listAgentModels(providerId),
    enabled,
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useAgentPreferences(scope: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agent.preferences(scope),
    queryFn: () => readAgentPreferences(),
    enabled,
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useAgentSessions(scope: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agent.sessions(scope),
    queryFn: () => listAgentSessions(),
    enabled,
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useAgentMessages(
  scope: string,
  sessionId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.agent.messages(scope, sessionId ?? ''),
    queryFn: () => listAgentMessages(sessionId!),
    enabled: enabled && Boolean(sessionId),
    staleTime: cachePolicies.mailList.staleTime,
  });
}

export function useAgentSessionMutations(scope: string) {
  const createSessionMutation = useMutation({
    mutationFn: (body: CreateAgentSessionRequest) => createAgentSession(body),
    onSuccess: () => {
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.agent.sessions(scope),
      });
    },
  });

  const deleteSessionMutation = useMutation({
    mutationFn: (sessionId: string) => deleteAgentSession(sessionId),
    onSuccess: () => {
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.agent.sessions(scope),
      });
    },
  });

  const updatePreferencesMutation = useMutation({
    mutationFn: (body: AgentPreferencesPatch) => updateAgentPreferences(body),
    onSuccess: () => {
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.agent.preferences(scope),
      });
    },
  });

  return {
    createSessionMutation,
    deleteSessionMutation,
    updatePreferencesMutation,
  };
}
