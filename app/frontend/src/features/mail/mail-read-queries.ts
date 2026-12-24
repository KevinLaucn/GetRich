import { queryOptions, type InfiniteData } from '@tanstack/react-query';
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
import { readMailComposeOriginal, readMailMessage, readMailThread } from '@/services/integrations/mail';
import type { MailMessageResponse, MailThreadResponse, MailThreadScopeMode } from '@/services/http-client';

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

export function mailMessageBodyRevision(
  threadRevision: string | null,
  message: { timestamp?: number | null; truncated?: boolean },
): string {
  return JSON.stringify([threadRevision, message.timestamp ?? null, message.truncated]);
}

/** Only reuse an exact in-memory reader identity; never cache old data under
 * a new revision, reuse a previous cursor, or override authorization/404. */
export function transientMailReadError(error: unknown): boolean {
  if (!error) return true;
  if (typeof error === 'string') return error.startsWith('请求失败: ');
  const { status, code, name } = error as { status?: number; code?: string; name?: string };
  if (status === 401 || status === 403 || status === 404 ||
      code === 'provider_auth' || code === 'provider_not_found' ||
      code === 'account_not_found' || code === 'mail_not_found' || code === 'login_required' ||
      code === 'mail_not_connected' || name === 'AbortError') return false;
  if (typeof status === 'number') return status === 0 || status === 408 || status === 429 || status >= 500;
  return name === 'TypeError' || name === 'NetworkError' || code === 'provider_unavailable';
}

export function previousThreadReaderPages(
  key: ReturnType<typeof queryKeys.mail.threadPage>,
): InfiniteData<MailThreadResponse> | undefined {
  const [, account, , thread, , scope, , mode] = key;
  const candidates = appQueryClient.getQueriesData<InfiniteData<MailThreadResponse>>({
    queryKey: queryKeys.mail.thread(account, thread),
  }).filter(([candidate, data]) => candidate[4] === 'pages' && candidate[5] === scope &&
    candidate[7] === mode && candidate[6] !== key[6] && Boolean(data?.pages.length));
  return candidates.sort(([a], [b]) =>
    (appQueryClient.getQueryState(b)?.dataUpdatedAt ?? 0) -
    (appQueryClient.getQueryState(a)?.dataUpdatedAt ?? 0))[0]?.[1];
}

export function previousMailReaderBody(
  key: ReturnType<typeof queryKeys.mail.messageBody>,
): BodyDetail | undefined {
  const [, account, , thread, , scope, message] = key;
  return appQueryClient.getQueriesData<BodyDetail>({ queryKey: queryKeys.mail.thread(account, thread) })
    .filter(([candidate, data]) => candidate.length === key.length && candidate[4] === 'body' &&
      candidate[5] === scope && candidate[6] === message && candidate[7] !== key[7] &&
      data && !data.bodyMissing)
    .sort(([a], [b]) => (appQueryClient.getQueryState(b)?.dataUpdatedAt ?? 0) -
      (appQueryClient.getQueryState(a)?.dataUpdatedAt ?? 0))[0]?.[1];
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
        const result = await readMailThread(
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
  return queryOptions<BodyDetail, Error, BodyDetail, ReturnType<typeof queryKeys.mail.messageBody>>({
    queryKey: queryKeys.mail.messageBody(scope, account, thread, message, revision),
    ...cachePolicies.mailBody,
    refetchOnWindowFocus: false,
    // A cold disclosure prepares this key before mounting its reader. On a
    // terminal error, show the retry affordance instead of refetching on mount.
    retryOnMount: false,
    retry: false,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      signal.throwIfAborted();
      const verified = readFreshComposeOriginal(scope, account, thread, message, revision);
      // The reader keeps its smaller rendering budget; a complete, small
      // compose result can also satisfy a subsequent body read.
      if (verified && verified.body.length <= 64_000) return verified;
      const { message: detail } = await readMailMessage(account, thread, message, signal);
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
      return detail;
    },
  });
}

type BodyDetail = MailMessageResponse['message'];

function completeOriginal(detail: BodyDetail | undefined): detail is BodyDetail {
  return Boolean(detail?.id && !detail.bodyMissing && !detail.truncated);
}

// Reader snapshots (including desktop fallback) may be truncated or stale.
// Only a successful scoped compose read can authorize reuse for sending.
export function mailComposeOriginalQuery(
  scope: string, account: string, thread: string, message: string, revision: string | null,
) {
  return queryOptions<BodyDetail, Error, BodyDetail, ReturnType<typeof queryKeys.mail.messageBody>>({
    queryKey: queryKeys.mail.messageBody(scope, account, thread, message, revision, 'compose'),
    ...cachePolicies.mailBody,
    staleTime: (query) => completeOriginal(query.state.data) ? cachePolicies.mailBody.staleTime : 0,
    retry: false,
    networkMode: 'always',
    queryFn: async ({ signal }): Promise<BodyDetail> => {
      signal.throwIfAborted();
      const { message: detail } = await readMailComposeOriginal(account, thread, message, signal);
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Mail scope changed.', 'AbortError');
      // The scoped server read can replace an opaque provider handle with its
      // canonical archived ID. The backend verifies both message and thread.
      if (!detail.id) throw new Error('未能核实原邮件，请重试。');
      return detail;
    },
  });
}

export function readFreshComposeOriginal(
  scope: string, account: string, thread: string, message: string, revision: string | null,
): BodyDetail | undefined {
  if (getMemoryCacheScope() !== scope) return undefined;
  const state = appQueryClient.getQueryState<BodyDetail>(
    queryKeys.mail.messageBody(scope, account, thread, message, revision, 'compose'),
  );
  return state && !state.isInvalidated && state.status === 'success' &&
    Date.now() - state.dataUpdatedAt < cachePolicies.mailBody.staleTime &&
    completeOriginal(state.data) ? state.data : undefined;
}

const bodyWaiters = new Map<string, { count: number; ownsFetch: boolean }>();

export function waitForMailBody(
  options: ReturnType<typeof mailBodyQuery> | ReturnType<typeof mailComposeOriginalQuery>,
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
  const pending = appQueryClient.fetchQuery<BodyDetail, Error, BodyDetail, ReturnType<typeof queryKeys.mail.messageBody>>(options);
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
