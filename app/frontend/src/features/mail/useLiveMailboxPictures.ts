import { useEffect, useState } from 'react';
import { readNylasContactPicture } from '@/services/integrations/nylas';

export function useLiveMailboxPictures(
  accounts: Array<{ id: string; email?: string | null }>,
): Record<string, string | null> {
  const [urls, setUrls] = useState<Record<string, string | null>>({});
  const identities = JSON.stringify(accounts.map(({ id, email }) => [id, email ?? '']));

  useEffect(() => {
    const controller = new AbortController();
    const queue = JSON.parse(identities) as Array<[string, string]>;
    const worker = async (): Promise<void> => {
      while (queue.length && !controller.signal.aborted) {
        const item = queue.shift();
        if (!item) continue;
        const [id, email] = item;
        if (!email) continue;
        try {
          const { url } = await readNylasContactPicture(id, email, controller.signal);
          if (!controller.signal.aborted) setUrls((current) => ({ ...current, [id]: url ?? null }));
        } catch {
          /* Keep initials when the account has no saved profile photo. */
        }
      }
    };
    void Promise.all([worker(), worker()]);
    return () => controller.abort();
  }, [identities]);

  return urls;
}
