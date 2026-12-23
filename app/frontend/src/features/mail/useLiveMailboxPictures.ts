import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import {
  cachePolicies,
  getMemoryCacheScope,
  queryKeys,
  subscribeCacheScope,
} from '@/lib/query-client';
import { readNylasContactPicture } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { queueMailContactPicture } from './mail-preview-queue';

export interface MailboxPictureState {
  url: string | null;
  pending: boolean;
}

export function useLiveMailboxPictures(
  accounts: Array<{ id: string; email?: string | null }>,
): Record<string, MailboxPictureState> {
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const nylasDisabled = snapshot.nylas?.data?.enabled === false;
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);

  const normalized = useMemo(
    () =>
      accounts.map(({ id, email }) => ({
        id,
        email: email?.trim().toLowerCase() ?? '',
      })),
    [accounts],
  );

  const results = useQueries({
    queries: normalized.map(({ id, email }) => ({
      queryKey: queryKeys.mail.contactPicture(id, email),
      enabled: Boolean(id && email) && !nylasDisabled,
      staleTime: cachePolicies.contactPicture.staleTime,
      gcTime: cachePolicies.contactPicture.gcTime,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const expectedScope = scope;
        const { url } = await queueMailContactPicture(signal, () =>
          readNylasContactPicture(id, email, signal),
        );
        signal.throwIfAborted();
        if (getMemoryCacheScope() !== expectedScope) {
          throw new DOMException('Mail scope changed.', 'AbortError');
        }
        return url ?? null;
      },
    })),
  });

  return useMemo(() => {
    const map: Record<string, MailboxPictureState> = {};
    normalized.forEach(({ id, email }, index) => {
      const enabled = Boolean(id && email) && !nylasDisabled;
      const result = results[index];
      const url = result?.data ?? null;
      const pending = enabled && result?.data === undefined && result?.status === 'pending';
      map[id] = { url, pending };
    });
    return map;
  }, [normalized, nylasDisabled, results]);
}
