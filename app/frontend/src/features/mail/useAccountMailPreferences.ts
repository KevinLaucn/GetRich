import { useCallback, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { notify } from '@/components/common/notifications';
import {
  broadcastQueryInvalidation,
  cachePolicies,
  getActiveCacheScopeKey,
  getActiveLiveCacheOwner,
  getCacheSessionGeneration,
  getMemoryCacheScope,
  queryKeys,
  readPersistentCache,
  removePersistentCacheEntry,
  writePersistentCache,
} from '@/lib/query-client';
import {
  readGmailConfig,
  readMailAccounts,
  type MailRequestError,
} from '@/services/integrations/mail';
import {
  readAccountMailPreferences,
  updateAccountMailPreferences,
  readAccountSession,
  usesAccountApi,
} from '@/services/auth/account-session';
import {
  isValidMailAccounts,
  type MailPreferences,
  type MailPreferencesPatch,
} from '@/services/http-client';
import { removeDisconnectedMailboxDrafts, removeUnboundMailDrafts } from './local-mail-drafts';
import { readMailAuthOutcome } from './mailbox-auth-outcome';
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

function retryablePreferencesError(error: unknown): boolean {
  const status = errorStatus(error);
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

export function useAccountMailPreferences(accountEmail: string | null | undefined) {
  const queryClient = useQueryClient();
  const [saveError, setSaveError] = useState('');
  const queryKey = queryKeys.account.preferences(accountEmail ?? '');
  const enabled = usesAccountApi && Boolean(accountEmail);

  const query = useQuery<MailPreferences>({
    queryKey,
    enabled,
    staleTime: cachePolicies.userPreferences.staleTime,
    gcTime: cachePolicies.userPreferences.gcTime,
    retry: (failureCount, error) => retryablePreferencesError(error) && failureCount < 1,
    // This read gates every online notification source. A temporary outage
    // must not leave a running browser or tray client silent until reload.
    refetchOnWindowFocus: query => query.state.status === 'error' && retryablePreferencesError(query.state.error),
    refetchInterval: query => query.state.status === 'error' && retryablePreferencesError(query.state.error)
      ? Math.min(30_000, 2_000 * 2 ** Math.min(4, query.state.errorUpdateCount - 1))
      : false,
    refetchIntervalInBackground: true,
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
      const scopeKey = getMemoryCacheScope();
      setSaveError('');
      try {
        await mutation.mutateAsync(patch);
        return true;
      } catch (reason) {
        // Block/unblock callers report their own operation-specific result.
        if (errorStatus(reason) !== 401 && patch.mailBlockedSenders === undefined) {
          notify.error({ title: '未能保存邮件偏好，请重试。', scopeKey });
        }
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
  return isValidMailAccounts(payload);
}

function directoryAccessDenied(error: unknown): boolean {
  return ['login_required', 'forbidden', 'integration_disabled'].includes(
    (error as MailRequestError | null)?.code ?? '',
  );
}

export function useCachedMailAccounts<T>(enabled: boolean) {
  const queryClient = useQueryClient();
  const [authReturn] = useState(() => {
    const outcome = readMailAuthOutcome(window.location.search);
    return outcome === 'connected' || outcome === 'connected_read_only';
  });
  const avatarAuthInvalidated = useRef(false);
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryKey = useMemo(() => queryKeys.integrations.mailAccounts(scopeKey), [scopeKey]);
  const cachedEntry = useMemo(
    () =>
      enabled
        ? readPersistentCache<T[]>('mailAccounts', scopeKey, isValidAccountArray<T>)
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
    refetchOnMount: authReturn ? 'always' : true,
    initialData: cachedEntry?.data,
    initialDataUpdatedAt: authReturn ? 0 : cachedEntry?.updatedAt,
    queryFn: async ({ signal }) => {
      const generation = getCacheSessionGeneration();
      const owner = getActiveLiveCacheOwner();
      const current = () => !signal.aborted && generation === getCacheSessionGeneration() &&
        Boolean(owner) && owner === getActiveLiveCacheOwner() && scopeKey === getActiveCacheScopeKey();
      const result = await readMailAccounts(signal, {
        fresh: true,
        onVerified: (directory, startedAt, directoryCurrent) => {
          if (owner && current()) {
            // A successful authoritative directory includes temporarily
            // unauthorized/re-auth-required mailboxes. Only absent identities
            // are removed. Keep directory fetch independent from local storage.
            void removeUnboundMailDrafts(owner, directory.accounts.map(({ id }) => id), startedAt, () => current() && directoryCurrent())
              .catch(() => { /* local storage is retried on the next verified directory */ });
          }
        },
      }).catch((error: unknown) => {
        if (directoryAccessDenied(error)) {
          removePersistentCacheEntry('mailAccounts', scopeKey, generation);
        }
        if ((error as MailRequestError | null)?.code === 'mail_not_connected') return { accounts: [] };
        throw error;
      });
      const accounts = result.accounts as T[];
      if (authReturn && current() && !avatarAuthInvalidated.current) {
        avatarAuthInvalidated.current = true;
        // The callback does not expose the acted-on mailbox. Revalidate only
        // the small picture cache for verified mailboxes, not mail histories.
        for (const account of result.accounts) {
          const pictures = ['mail', account.id, 'contactPicture'] as const;
          void queryClient.cancelQueries({ queryKey: pictures }).then(() => {
            if (!current()) return;
            void queryClient.resetQueries({ queryKey: pictures });
            broadcastQueryInvalidation(pictures);
          });
        }
      }
      writePersistentCache('mailAccounts', scopeKey, accounts, generation);
      return accounts;
    },
  });

  const setAccounts = useCallback(
    (updater: (current: T[]) => T[]) => {
      const next = updater(queryClient.getQueryData<T[]>(queryKey) ?? []);
      writePersistentCache('mailAccounts', scopeKey, next, getCacheSessionGeneration());
      queryClient.setQueryData<T[]>(queryKey, next);
    },
    [queryClient, queryKey, scopeKey],
  );

  const owner = getActiveLiveCacheOwner();
  const generation = getCacheSessionGeneration();
  const confirmDisconnected = useCallback((id: string) => {
    const current = () => Boolean(owner) && owner === getActiveLiveCacheOwner() &&
      generation === getCacheSessionGeneration() && scopeKey === getActiveCacheScopeKey();
    if (!owner || !current()) return;
    // Cancel older directory responses before changing the account projection.
    void queryClient.cancelQueries({ queryKey });
    setAccounts((accounts) => accounts.filter((account) => (account as { id?: string }).id !== id));
    void removeDisconnectedMailboxDrafts(owner, id, current)
      .catch(() => { /* a subsequent successful directory reconciles the web store */ });
    broadcastQueryInvalidation(queryKey);
    void queryClient.invalidateQueries({ queryKey });
  }, [owner, generation, scopeKey, queryClient, queryKey, setAccounts]);

  return {
    confirmDisconnected,
    accounts: enabled && !directoryAccessDenied(query.error) ? (query.data ?? []) : [],
    isPending: enabled && query.isPending && !query.data,
    error: enabled ? query.error : null,
    refetch: query.refetch,
    setAccounts,
  };
}

export function useCachedMailConnection(enabled: boolean) {
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryKey = useMemo(
    () => queryKeys.integrations.mailStatus(scopeKey),
    [scopeKey],
  );
  const query = useQuery<{ configured: Record<string, unknown> | null; trackingAvailable?: boolean }>({
    queryKey,
    enabled,
    staleTime: cachePolicies.integrationLifecycle.staleTime,
    gcTime: cachePolicies.integrationLifecycle.gcTime,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const data = await readGmailConfig(signal);
      return {
        configured: data.configured ? {} : null,
        trackingAvailable: data.trackingAvailable,
      };
    },
  });

  return {
    data: enabled ? query.data : undefined,
    isPending: enabled && query.isPending && !query.data,
    error: enabled ? query.error : null,
    refetch: query.refetch,
  };
}
