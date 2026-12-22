import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { readNylasContactPicture } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { queueMailContactPicture } from './mail-preview-queue';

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
  const nylasDisabled = snapshot.nylas?.data?.enabled === false;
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
    queries: emails.map((email) => ({
      queryKey: queryKeys.mail.contactPicture(account, email),
      enabled: Boolean(account) && !nylasDisabled,
      staleTime: cachePolicies.contactPicture.staleTime,
      gcTime: cachePolicies.contactPicture.gcTime,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { url } = await queueMailContactPicture(signal, () =>
          readNylasContactPicture(account, email, signal),
        );
        return url ?? null;
      },
    })),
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
