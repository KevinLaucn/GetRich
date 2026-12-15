import { useEffect, useState } from 'react';
import { readNylasContactPicture } from '@/services/integrations/nylas';

export interface ContactPictureMessage {
  from?: Array<{ email?: string | null }> | null;
  to?: Array<{ email?: string | null }> | null;
  cc?: Array<{ email?: string | null }> | null;
}

export function useLiveContactPictures(
  account: string,
  messages: ContactPictureMessage[],
): Record<string, string | null> {
  const [result, setResult] = useState<{ account: string; urls: Record<string, string | null> }>({
    account,
    urls: {},
  });
  const emails = JSON.stringify(
    [
      ...new Set(
        messages.flatMap((message) =>
          [...(message.from ?? []), ...(message.to ?? []), ...(message.cc ?? [])]
            .map(({ email }) => email?.trim().toLowerCase())
            .filter((email): email is string => Boolean(email)),
        ),
      ),
    ].sort(),
  );

  useEffect(() => {
    const controller = new AbortController();
    const queue = JSON.parse(emails) as string[];
    const worker = async (): Promise<void> => {
      while (queue.length && !controller.signal.aborted) {
        const email = queue.shift();
        if (!email) continue;
        try {
          const { url } = await readNylasContactPicture(account, email, controller.signal);
          if (!controller.signal.aborted) {
            setResult((current) => ({
              account,
              urls: { ...(current.account === account ? current.urls : {}), [email]: url ?? null },
            }));
          }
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
