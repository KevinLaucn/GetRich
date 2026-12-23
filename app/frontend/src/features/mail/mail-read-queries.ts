import { queryOptions } from '@tanstack/react-query';
import {
  appQueryClient,
  cachePolicies,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  getMemoryCacheScope,
  queryKeys,
  readPersistentIdbEntry,
  showPagedMailSnapshot,
  removePersistentIdbEntry,
  writePersistentIdbEntry,
} from '@/lib/query-client';
import { readNylasMessage, readNylasThread } from '@/services/integrations/nylas';
import type { MailThreadResponse, MailThreadScopeMode } from '@/services/http-client';

export function threadIdbKey(
  account: string,
  thread: string,
  revision: string | null,
  scopeMode: MailThreadScopeMode,
): string {
  return JSON.stringify([account, thread, revision, scopeMode]);
}

export async function hydrateThreadFromIdb(
  queryKey: readonly unknown[],
  expectedScope: string,
  account: string,
  thread: string,
  revision: string | null,
  scopeMode: MailThreadScopeMode = 'conversation',
): Promise<boolean> {
  if (appQueryClient.getQueryData(queryKey) !== undefined) return false;
  const generation = getCacheSessionGeneration();
  const cached = await readPersistentIdbEntry<MailThreadResponse>(
    'mailThreads',
    threadIdbKey(account, thread, revision, scopeMode),
    Date.now(),
    generation,
  );
  if (!cached || getMemoryCacheScope() !== expectedScope) return false;
  return showPagedMailSnapshot(queryKey, cached.data, cached.updatedAt);
}

export type MailThreadRevision = { timestamp?: number | null; count?: number | null };

export function mailThreadRevision(thread: MailThreadRevision): string | null {
  return thread.timestamp == null && thread.count == null
    ? null
    : JSON.stringify([thread.timestamp ?? null, thread.count ?? null]);
}

/** Foreground detail reads are only started after the user opens a thread. */
export function mailThreadQuery(
  scope: string,
  account: string,
  thread: string,
  revision: string | null,
  scopeMode: MailThreadScopeMode = 'conversation',
) {
  return {
    queryKey: queryKeys.mail.threadPage(scope, account, thread, revision, scopeMode),
    ...cachePolicies.mailDetail,
    initialPageParam: null as string | null,
    getNextPageParam: (page: MailThreadResponse) => page.nextCursor ?? null,
    queryFn: async ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const generation = getCacheSessionGeneration();
      const expectedScopeKey = getActiveCacheScopeKey();
      const idbKey = threadIdbKey(account, thread, revision, scopeMode);
      try {
        const result = await readNylasThread(
          account,
          thread,
          pageParam,
          signal,
          false,
          scopeMode,
        );
        signal.throwIfAborted();
        if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
        if (pageParam === null && Array.isArray(result.messages) && result.messages.length > 0) {
          void writePersistentIdbEntry('mailThreads', idbKey, result, generation, Date.now(), expectedScopeKey, account);
        }
        return result;
      } catch (error) {
        if (pageParam !== null && (error as { code?: string } | null)?.code === 'mail_cursor_expired') {
          void removePersistentIdbEntry('mailThreads', idbKey, expectedScopeKey);
        }
        throw error;
      }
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
      const { message: detail } = await readNylasMessage(account, thread, message, signal);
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

export function prefetchThreadMessageBodies(
  items: readonly ReturnType<typeof mailBodyQuery>[],
  signal: AbortSignal,
  concurrency = 2,
): void {
  if (signal.aborted || !items.length) return;
  const queue = items.filter((options) => {
    if (appQueryClient.getQueryData(options.queryKey) !== undefined) return false;
    return appQueryClient.getQueryState(options.queryKey)?.fetchStatus !== 'fetching';
  });
  if (!queue.length) return;
  let index = 0;
  const workerCount = Math.min(Math.max(1, concurrency), queue.length);
  const runWorker = async () => {
    while (!signal.aborted) {
      const current = queue[index];
      index += 1;
      if (!current) return;
      if (appQueryClient.getQueryData(current.queryKey) !== undefined) continue;
      try {
        await appQueryClient.prefetchQuery(current);
      } catch {
        // Silent background warmup; clicking the card handles visible errors.
      }
    }
  };
  for (let i = 0; i < workerCount; i += 1) {
    void runWorker();
  }
}
