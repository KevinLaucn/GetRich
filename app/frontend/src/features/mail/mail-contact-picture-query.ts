import { queryOptions } from '@tanstack/react-query';
import { cachePolicies, getMemoryCacheScope, queryKeys } from '@/lib/query-client';
import { readMailContactPicture } from '@/services/integrations/mail';
import { queueMailContactPicture } from './mail-preview-queue';

// The sender/reply avatar and mailbox selector share the exact same scoped
// request. Missing pictures expire sooner; upstream failures remain errors.
export function mailContactPictureQuery(scope: string, account: string, email: string, enabled: boolean) {
  return queryOptions<string | null, Error, string | null, ReturnType<typeof queryKeys.mail.contactPicture>>({
    queryKey: queryKeys.mail.contactPicture(account, email, scope),
    enabled,
    staleTime: (query) => query.state.data === null ? 5 * 60_000 : cachePolicies.contactPicture.staleTime,
    gcTime: cachePolicies.contactPicture.gcTime,
    retry: false,
    queryFn: async ({ signal }): Promise<string | null> => {
      const { url } = await queueMailContactPicture(signal, () => readMailContactPicture(account, email, signal));
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
      return url ?? null;
    },
  });
}
