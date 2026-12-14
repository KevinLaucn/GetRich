import { useEffect, useState } from 'react';
import { readNylasContactPicture } from '@/services/integrations/nylas';

export function useLiveContactPictures(account, messages) {
  const [result, setResult] = useState({ account, urls: {} });
  const emails = JSON.stringify([...new Set(messages.flatMap((message) =>
    [...(message.from ?? []), ...(message.to ?? []), ...(message.cc ?? [])]
      .map(({ email }) => email?.trim().toLowerCase()).filter(Boolean)))].sort());
  useEffect(() => {
    const controller = new AbortController();
    const queue = JSON.parse(emails);
    // Keep photo requests independent of mail loading, with bounded concurrency.
    const worker = async () => {
      while (queue.length && !controller.signal.aborted) {
        const email = queue.shift();
        try {
          const { url } = await readNylasContactPicture(account, email, controller.signal);
          if (!controller.signal.aborted) setResult((current) => ({
            account,
            urls: { ...(current.account === account ? current.urls : {}), [email]: url },
          }));
        } catch {
          // Missing contact scopes and unavailable photos retain the initials fallback.
        }
      }
    };
    void Promise.all([worker(), worker()]);
    return () => controller.abort();
  }, [account, emails]);
  return result.account === account ? result.urls : {};
}
