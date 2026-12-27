import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { mailContactPictureQuery } from './mail-contact-picture-query';
import { integrationStatuses } from '@/services/integrations/connection-state';

export interface ContactPictureMessage {
  from?: Array<{ email?: string | null }> | null;
  to?: Array<{ email?: string | null }> | null;
  cc?: Array<{ email?: string | null }> | null;
}

export function useLiveContactPictures(
  account: string,
  messages: ContactPictureMessage[],
): Record<string, string | null> {
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const mailDisabled = snapshot.gmail?.data?.enabled === false;
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const emails = useMemo(
    () =>
      [
        ...new Set(
          messages.flatMap((message) =>
            [...(message.from ?? []), ...(message.to ?? []), ...(message.cc ?? [])]
              .map(({ email }) => email?.trim().toLowerCase())
              .filter((email): email is string => Boolean(email)),
          ),
        ),
      ].sort(),
    [messages],
  );

  const results = useQueries({
    queries: emails.map((email) => mailContactPictureQuery(scope, account, email, Boolean(account) && !mailDisabled)),
  });

  return useMemo(() => {
    const urls: Record<string, string | null> = {};
    emails.forEach((email, index) => {
      const data = results[index]?.data;
      if (data !== undefined) {
        urls[email] = data;
      }
    });
    return urls;
  }, [emails, results]);
}
