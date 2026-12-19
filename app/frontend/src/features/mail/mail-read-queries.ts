import { queryOptions } from '@tanstack/react-query';
import { appQueryClient, cachePolicies, getMemoryCacheScope, queryKeys } from '@/lib/query-client';
import { readNylasMessage, readNylasThread } from '@/services/integrations/nylas';
import type { MailThreadResponse, MailThreadScopeMode } from '@/services/http-client';

export type MailThreadRevision = { timestamp?: number | null; count?: number | null };

export function mailThreadRevision(thread: MailThreadRevision): string | null {
  return thread.timestamp == null && thread.count == null
    ? null
    : JSON.stringify([thread.timestamp ?? null, thread.count ?? null]);
}

/** Same query key, data and fetch mapping for speculative and foreground reads.
 * Only the foreground reader may fall back to the provider on a cold archive. */
export function mailThreadQuery(
  scope: string,
  account: string,
  thread: string,
  revision: string | null,
  archiveOnly = false,
  scopeMode: MailThreadScopeMode = 'conversation',
) {
  return {
    queryKey: queryKeys.mail.threadPage(scope, account, thread, revision, scopeMode),
    ...cachePolicies.mailDetail,
    initialPageParam: null as string | null,
    getNextPageParam: (page: MailThreadResponse) => page.nextCursor ?? null,
    queryFn: async ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const result = await readNylasThread(
        account,
        thread,
        pageParam,
        signal,
        undefined,
        archiveOnly,
        scopeMode,
      );
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
      return result;
    },
  };
}

export function mailBodyQuery(
  scope: string,
  account: string,
  thread: string,
  message: string,
  revision: string | null,
) {
  return queryOptions({
    queryKey: queryKeys.mail.messageBody(scope, account, thread, message, revision),
    ...cachePolicies.mailBody,
    refetchOnWindowFocus: false,
    // A cold disclosure prepares this key before mounting its reader. On a
    // terminal error, show the retry affordance instead of refetching on mount.
    retryOnMount: false,
    retry: false,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const { message: detail } = await readNylasMessage(account, thread, message, signal, true);
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
      return detail;
    },
  });
}

const bodyWaiters = new Map<string, { count: number; ownsFetch: boolean }>();

export function waitForMailBody(
  options: ReturnType<typeof mailBodyQuery>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { queryKey } = options;
  const key = JSON.stringify(queryKey);
  const existing = bodyWaiters.get(key);
  const group = existing ?? {
    count: 0,
    ownsFetch: appQueryClient.getQueryState(queryKey)?.fetchStatus !== 'fetching',
  };
  bodyWaiters.set(key, group);
  group.count += 1;
  const pending = appQueryClient.fetchQuery(options);
  return new Promise<Awaited<typeof pending>>((resolve, reject) => {
    let done = false;
    const release = () => {
      if (done) return false;
      done = true;
      signal.removeEventListener('abort', abort);
      group.count -= 1;
      if (group.count === 0) bodyWaiters.delete(key);
      return true;
    };
    const abort = () => {
      if (!release()) return;
      const query = appQueryClient.getQueryCache().find({ queryKey, exact: true });
      // An expanded viewer or another imperative translation can be using
      // this operation; cancel only when the final interested reader leaves.
      if (group.ownsFetch && group.count === 0 && query?.getObserversCount() === 0) {
        void appQueryClient.cancelQueries({ queryKey, exact: true });
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pending.then(
      (value) => { if (release()) resolve(value); },
      (error: unknown) => { if (release()) reject(error); },
    );
  });
}
