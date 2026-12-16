import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { readNylasContactPicture } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';

export interface ContactPictureMessage {
  from?: Array<{ email?: string | null }> | null;
  to?: Array<{ email?: string | null }> | null;
  cc?: Array<{ email?: string | null }> | null;
}

const MAX_CONCURRENT_PICTURE_REQUESTS = 2;
let activePictureRequests = 0;
const pendingPictureQueue: Array<() => void> = [];

function schedulePictureRequest<T>(
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      activePictureRequests += 1;
      void task()
        .then(resolve, reject)
        .finally(() => {
          activePictureRequests = Math.max(0, activePictureRequests - 1);
          const next = pendingPictureQueue.shift();
          if (next) next();
        });
    };

    if (activePictureRequests < MAX_CONCURRENT_PICTURE_REQUESTS) {
      run();
    } else {
      pendingPictureQueue.push(run);
    }
  });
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
        const { url } = await schedulePictureRequest(signal, () =>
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
