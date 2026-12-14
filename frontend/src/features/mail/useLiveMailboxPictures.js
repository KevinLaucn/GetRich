import { useEffect, useState } from 'react';
import { readNylasContactPicture } from '@/services/integrations/nylas';

export function useLiveMailboxPictures(accounts) {
  const [urls, setUrls] = useState({});
  const identities = JSON.stringify(accounts.map(({ id, email }) => [id, email]));
  useEffect(() => {
    const controller = new AbortController();
    const queue = JSON.parse(identities);
    const worker = async () => {
      while (queue.length && !controller.signal.aborted) {
        const [id, email] = queue.shift();
        if (!email) continue;
        try {
          const { url } = await readNylasContactPicture(id, email, controller.signal);
          if (!controller.signal.aborted) setUrls((current) => ({ ...current, [id]: url }));
        } catch { /* Keep initials when the account has no saved profile photo. */ }
      }
    };
    void Promise.all([worker(), worker()]);
    return () => controller.abort();
  }, [identities]);
  return urls;
}
