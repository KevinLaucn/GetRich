import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import {
  getMemoryCacheScope,
  subscribeCacheScope,
} from '@/lib/query-client';
import { mailContactPictureQuery } from './mail-contact-picture-query';
import { integrationStatuses } from '@/services/integrations/connection-state';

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
  const mailDisabled = snapshot.gmail?.data?.enabled === false;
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
    queries: normalized.map(({ id, email }) => mailContactPictureQuery(scope, id, email, Boolean(id && email) && !mailDisabled)),
  });

  return useMemo(() => {
    const map: Record<string, MailboxPictureState> = {};
    normalized.forEach(({ id, email }, index) => {
      const enabled = Boolean(id && email) && !mailDisabled;
      const result = results[index];
      const url = result?.data ?? null;
      const pending = enabled && result?.data === undefined && result?.status === 'pending';
      map[id] = { url, pending };
    });
    return map;
  }, [normalized, mailDisabled, results]);
}
