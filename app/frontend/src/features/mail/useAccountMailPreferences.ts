import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  broadcastQueryInvalidation,
  cachePolicies,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  queryKeys,
  readPersistentCache,
  removePersistentCacheEntry,
  writePersistentCache,
} from '@/lib/query-client';
import {
  readNylasConnection,
  readNylasMailAccounts,
  type NylasRequestError,
} from '@/services/integrations/nylas';
import {
  readAccountMailPreferences,
  updateAccountMailPreferences,
  readAccountSession,
  usesLocalAccountApi,
} from '@/services/auth/account-session';
import {
  isValidNylasStatusResponse,
  type MailPreferences,
  type MailPreferencesPatch,
} from '@/services/http-client';
export type { MailPreferences, MailPreferencesPatch };

export function resolveMailRemoteImagesMode(
  preferences?: { mailRemoteImagesMode?: unknown; mailRemoteImagesEnabled?: unknown },
): 'always' | 'manual' | 'never' {
  const mode = preferences?.mailRemoteImagesMode;
  return mode === 'always' || mode === 'manual' || mode === 'never'
    ? mode
    : preferences?.mailRemoteImagesEnabled === true ? 'always' : 'manual';
}

const defaults: MailPreferences = {
  mailRemoteImagesEnabled: false,
  mailRemoteImagesMode: 'manual',
  mailOpenTrackingEnabled: false,
  mailBlockTrackersEnabled: true,
  mailNotificationsEnabled: true,
  mailNotificationScope: 'all',
  mailNotificationPreview: true,
  mailNotificationSound: false,
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  browserNotificationsEnabled: false,
  mailDefaultSendAccount: 'primary',
  mailDefaultReplyMode: 'reply',
  mailUndoSendSeconds: 5,
  mailAutoArchiveOnSend: true,
  mailBlockedSenders: [],
};

const loginRequired = '请退出后重新登录，再管理账号的邮件偏好。';

function errorStatus(reason: unknown): number | undefined {
  return typeof reason === 'object' && reason !== null && 'status' in reason
    ? (reason as { status?: number }).status
    : undefined;
}

export function useAccountMailPreferences(accountEmail: string | null | undefined) {
  const queryClient = useQueryClient();
  const [saveError, setSaveError] = useState('');
  const queryKey = queryKeys.account.preferences(accountEmail ?? '');
  const enabled = usesLocalAccountApi && Boolean(accountEmail);

  const query = useQuery<MailPreferences>({
    queryKey,
    enabled,
    staleTime: cachePolicies.userPreferences.staleTime,
    gcTime: cachePolicies.userPreferences.gcTime,
    retry: (failureCount, error) => errorStatus(error) !== 401 && failureCount < 1,
    queryFn: async ({ signal }) => {
      const session = await readAccountSession(signal);
      if (session?.email !== accountEmail) {
        throw Object.assign(new Error(loginRequired), { status: 401 });
      }
      return (await readAccountMailPreferences(signal)) as MailPreferences;
    },
  });

  const mutation = useMutation({
    mutationFn: async (patch: MailPreferencesPatch) => {
      const session = await readAccountSession();
      if (session?.email !== accountEmail) {
        throw Object.assign(new Error(loginRequired), { status: 401 });
      }
      return (await updateAccountMailPreferences(patch)) as MailPreferences;
    },
    onSuccess: (next) => {
      setSaveError('');
      queryClient.setQueryData(queryKey, next);
      broadcastQueryInvalidation(queryKey);
    },
    onError: (reason: unknown) => {
      if (errorStatus(reason) === 401) {
        queryClient.removeQueries({ queryKey });
        setSaveError(loginRequired);
      } else {
        setSaveError('未能保存邮件偏好，请重试。');
      }
    },
  });

  const reload = useCallback(() => {
    setSaveError('');
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const update = useCallback(
    async (patch: MailPreferencesPatch): Promise<boolean> => {
      if (!query.isSuccess || mutation.isPending) return false;
      setSaveError('');
      try {
        await mutation.mutateAsync(patch);
        return true;
      } catch {
        return false;
      }
    },
    [mutation, query.isSuccess],
  );

  const loadError = query.error
    ? errorStatus(query.error) === 401
      ? loginRequired
      : '未能加载邮件设置。'
    : '';

  return {
    preferences: query.data ?? defaults,
    ready: query.isSuccess,
    loading: enabled && query.isPending,
    pending: mutation.isPending,
    error: saveError || loadError,
    update,
    reload,
  };
}

function isValidAccountArray<T>(payload: unknown): payload is T[] {
  return Array.isArray(payload) && payload.every((item) => Boolean(item) && typeof item === 'object');
}

function isValidNylasConnection<T>(payload: unknown): payload is T {
  return isValidNylasStatusResponse(payload);
}

function directoryAccessDenied(error: unknown): boolean {
  return ['login_required', 'forbidden', 'integration_disabled'].includes(
    (error as NylasRequestError | null)?.code ?? '',
  );
}

export function useCachedNylasMailAccounts<T>(enabled: boolean) {
  const queryClient = useQueryClient();
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryKey = useMemo(() => queryKeys.integrations.nylasAccounts(scopeKey), [scopeKey]);
  const cachedEntry = useMemo(
    () =>
      enabled
        ? readPersistentCache<T[]>('nylasAccounts', scopeKey, isValidAccountArray<T>)
        : undefined,
    [enabled, scopeKey],
  );
  const query = useQuery<T[]>({
    queryKey,
    enabled,
    // The directory service already handles provider rate limits and Retry-After.
    retry: false,
    staleTime: cachePolicies.integrationLifecycle.staleTime,
    gcTime: cachePolicies.integrationLifecycle.gcTime,
    refetchOnWindowFocus: false,
    initialData: cachedEntry?.data,
    initialDataUpdatedAt: cachedEntry?.updatedAt,
    queryFn: async ({ signal }) => {
      const generation = getCacheSessionGeneration();
      const result = await readNylasMailAccounts(signal).catch((error: unknown) => {
        if (directoryAccessDenied(error)) {
          removePersistentCacheEntry('nylasAccounts', scopeKey, generation);
        }
        if ((error as NylasRequestError | null)?.code === 'mail_not_connected') return { accounts: [] };
        throw error;
      });
      const accounts = result.accounts as T[];
      writePersistentCache('nylasAccounts', scopeKey, accounts, generation);
      return accounts;
    },
  });

  const setAccounts = useCallback(
    (updater: (current: T[]) => T[]) => {
      const next = updater(queryClient.getQueryData<T[]>(queryKey) ?? []);
      writePersistentCache('nylasAccounts', scopeKey, next, getCacheSessionGeneration());
      queryClient.setQueryData<T[]>(queryKey, next);
    },
    [queryClient, queryKey, scopeKey],
  );

  return {
    accounts: enabled && !directoryAccessDenied(query.error) ? (query.data ?? []) : [],
    isPending: enabled && query.isPending && !query.data,
    error: enabled ? query.error : null,
    refetch: query.refetch,
    setAccounts,
  };
}

export function useCachedNylasConnection<T>(enabled: boolean) {
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryKey = useMemo(
    () => queryKeys.integrations.nylasStatus(scopeKey),
    [scopeKey],
  );
  const cachedEntry = useMemo(
    () =>
      enabled
        ? readPersistentCache<T>('nylasConnection', scopeKey, isValidNylasConnection<T>)
        : undefined,
    [enabled, scopeKey],
  );
  const query = useQuery<T>({
    queryKey,
    enabled,
    staleTime: cachePolicies.integrationLifecycle.staleTime,
    gcTime: cachePolicies.integrationLifecycle.gcTime,
    refetchOnWindowFocus: false,
    initialData: cachedEntry?.data,
    initialDataUpdatedAt: cachedEntry?.updatedAt,
    queryFn: async ({ signal }) => {
      const generation = getCacheSessionGeneration();
      const data = (await readNylasConnection(signal)) as T;
      writePersistentCache('nylasConnection', scopeKey, data, generation);
      return data;
    },
  });

  return {
    data: enabled ? query.data : undefined,
    isPending: enabled && query.isPending && !query.data,
    error: enabled ? query.error : null,
    refetch: query.refetch,
  };
}
