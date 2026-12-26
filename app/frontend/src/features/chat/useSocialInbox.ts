import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useInfiniteList } from '@/hooks/list';
import {
  cachePolicies,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  getMemoryCacheScope,
  queryKeys,
  readPersistentCache,
  subscribeCacheScope,
  writePersistentCache,
} from '@/lib/query-client';
import {
  isValidSocialInboxConfiguration,
  requestAccountOperation,
  type ApiContractError,
  type SocialInboxConfiguration,
  type SocialInboxConversation,
  type SocialInboxList,
  type SocialInboxMessage,
  type SocialInboxMessages,
} from '@/services/http-client';
import { integrationStatuses } from '@/services/integrations/connection-state';

function isValidSocialInboxConfig(payload: unknown): payload is SocialInboxConfiguration {
  return isValidSocialInboxConfiguration(payload);
}

export function useSocialInboxConfiguration(enabled = true) {
  const queryClient = useQueryClient();
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryKey = useMemo(() => queryKeys.social.config(scopeKey), [scopeKey]);
  const cachedEntry = useMemo(
    () =>
      enabled
        ? readPersistentCache<SocialInboxConfiguration>(
            'socialInboxConfig',
            scopeKey,
            isValidSocialInboxConfig,
          )
        : undefined,
    [enabled, scopeKey],
  );
  const query = useQuery<SocialInboxConfiguration>({
    queryKey,
    enabled,
    staleTime: cachePolicies.integrationLifecycle.staleTime,
    gcTime: cachePolicies.integrationLifecycle.gcTime,
    refetchOnWindowFocus: false,
    initialData: cachedEntry?.data,
    initialDataUpdatedAt: cachedEntry?.updatedAt,
    queryFn: async ({ signal }) => {
      const generation = getCacheSessionGeneration();
      const fresh = await requestAccountOperation('socialInboxConfigurationRead', { signal });
      signal.throwIfAborted();
      writePersistentCache('socialInboxConfig', scopeKey, fresh, generation);
      return fresh;
    },
  });

  const setCachedConfig = useCallback(
    (next: SocialInboxConfiguration) => {
      if (scopeKey !== (getActiveCacheScopeKey() || 'default')) return;
      writePersistentCache('socialInboxConfig', scopeKey, next, getCacheSessionGeneration());
      queryClient.setQueryData(queryKey, next);
    },
    [queryClient, queryKey, scopeKey],
  );

  const commitConfig = useCallback(
    (next: SocialInboxConfiguration) => {
      if (scopeKey !== (getActiveCacheScopeKey() || 'default')) return;
      void queryClient.cancelQueries({ queryKey, exact: true }, { revert: false, silent: true });
      setCachedConfig(next);
      queryClient.removeQueries({ queryKey: queryKeys.social.messageScope(getMemoryCacheScope()) });
      // A changed subscription invalidates the existing account list, including cached empty results.
      void queryClient.resetQueries({ queryKey: queryKeys.social.inbox(scopeKey), exact: true });
    },
    [queryClient, queryKey, scopeKey, setCachedConfig],
  );

  const reload = useCallback(() => query.refetch(), [query]);

  return {
    config: enabled ? query.data : undefined,
    loading: enabled && query.isPending && !query.data,
    error: enabled && query.error && !query.data ? socialInboxError(query.error) : '',
    setCachedConfig,
    commitConfig,
    reload,
  };
}

export function socialInboxError(error: unknown): string {
  const { code } = (error ?? {}) as Partial<ApiContractError>;
  if (code === 'inbox_access_unavailable') return '无法读取私信，请检查 Zernio 的消息权限。';
  if (code === 'integration_changed') return '渠道配置已更新，请刷新后重试。';
  if (code === 'inbox_page_changed') return '分页期间会话列表已变化，请刷新后继续。';
  if (code === 'integration_disabled') return '该服务或聊天渠道已暂停，请先启用后再试。';
  if (code === 'provider_limit') return 'Zernio 暂时限流，请稍后刷新。';
  if (code === 'inbox_conversation_unavailable') return '此会话已不可用，请刷新会话列表。';
  if (code === 'inbox_account_unavailable') return '有账号已不可用或不属于当前渠道，请重新加载后选择。';
  if (code === 'inbox_account_limit_exceeded') return '全局最多只能选择 8 个聊天收件账号。';
  if (code === 'inbox_reply_window_closed') return '已超出平台回复窗口，需要使用已批准的模板。';
  if (code === 'inbox_reply_unconfirmed') return '发送结果未确认。先刷新核对；原文重试会沿用同一发送编号。';
  if (code === 'inbox_reply_conflict') return '上一笔发送仍可能在处理。请刷新核对，再用原文重试。';
  if (code === 'inbox_reply_refused') return '平台未接受这条回复，请检查渠道限制后重试。';
  return '暂时无法读取 Zernio，请重试。';
}

export function socialReplyFailure(error: unknown): { message: string; definitelyNotSent: boolean } {
  const { code } = (error ?? {}) as Partial<ApiContractError>;
  const definitelyNotSent = [
    'inbox_reply_window_closed',
    'inbox_reply_refused',
    'inbox_conversation_unavailable',
    'inbox_access_unavailable',
    'invalid_request',
    'login_required',
    'request_not_allowed',
    'provider_limit',
  ].includes(code ?? '');
  if (code === 'invalid_request') return { message: '回复格式不符合要求，请检查文字后再发送。', definitelyNotSent };
  const message = definitelyNotSent || code === 'inbox_reply_conflict'
    ? socialInboxError(error)
    : socialInboxError({ code: 'inbox_reply_unconfirmed' });
  return { message, definitelyNotSent };
}

export function useSocialInbox(scope: string | null) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => queryKeys.social.inbox(scope ?? ''), [scope]);
  const integrationSnapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const zernioDisabled = integrationSnapshot.zernio?.data?.state === 'disabled';

  const getItems = useCallback((page: SocialInboxList) => page.conversations, []);
  const setItems = useCallback(
    (page: SocialInboxList, conversations: SocialInboxConversation[]): SocialInboxList => ({
      ...page,
      conversations,
    }),
    [],
  );
  const getItemKey = useCallback(
    (item: SocialInboxConversation) => `${item.accountId}:${item.id}`,
    [],
  );
  const getNextPageParam = useCallback(
    (lastPage: SocialInboxList) => lastPage.nextCursor ?? null,
    [],
  );
  const queryFn = useCallback(
    ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) =>
      requestAccountOperation('socialInboxPageRead', {
        body: { cursor: pageParam ?? undefined },
        signal,
      }),
    [],
  );

  const list = useInfiniteList<SocialInboxList, SocialInboxConversation, string | null>({
    queryKey,
    queryFn,
    getNextPageParam,
    getItems,
    setItems,
    getItemKey,
    staleTime: cachePolicies.socialInbox.staleTime,
    gcTime: cachePolicies.socialInbox.gcTime,
    enabled: Boolean(scope),
    refreshHeadOnReconnect: true,
    // Conversation paging falls back to an explicit retry on provider failures.
    retry: () => false,
  });

  const { refreshHead, refreshLoadedPages } = list;
  const nextPageRequiresRefresh = ['integration_changed', 'inbox_page_changed', 'invalid_request'].includes(
    (list.nextPageError as Partial<ApiContractError> | undefined)?.code ?? '',
  );
  const refreshHistory = useCallback(() => {
    const memoryScope = getMemoryCacheScope();
    const historyKey = { queryKey: queryKeys.social.messageScope(memoryScope) };
    // A head request started before the event must not satisfy its invalidation.
    void queryClient.cancelQueries(historyKey).then(() => {
      if (getMemoryCacheScope() === memoryScope) return queryClient.invalidateQueries(historyKey);
    });
  }, [queryClient]);
  const refreshPassive = useCallback(() => {
    if (!scope || getActiveCacheScopeKey() !== scope) return;
    void refreshHead();
    refreshHistory();
  }, [refreshHead, refreshHistory, scope]);
  const refresh = useCallback(() => {
    if (!scope || getActiveCacheScopeKey() !== scope) return;
    if (nextPageRequiresRefresh) {
      void refreshLoadedPages();
      refreshHistory();
    } else refreshPassive();
  }, [nextPageRequiresRefresh, refreshHistory, refreshLoadedPages, refreshPassive, scope]);

  const data = useMemo<SocialInboxList | undefined>(() => {
    if (!scope || !list.pages.length) return undefined;
    const first = list.pages[0];
    const last = list.pages[list.pages.length - 1];
    const failed = [...new Set(list.pages.flatMap((p) => p.failedAccountIds))];
    return {
      accounts: first.accounts,
      conversations: list.items,
      failedAccountIds: failed,
      truncated: Boolean(last.truncated),
      webhookChangeToken: first.webhookChangeToken,
      nextCursor: list.hasNextPage ? (last.nextCursor ?? undefined) : undefined,
    };
  }, [list.hasNextPage, list.items, list.pages, scope]);

  const token = data?.webhookChangeToken;
  const busy = list.isFetching;

  useEffect(() => {
    if (!scope || !token || busy || zernioDisabled) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (controller.signal.aborted || document.hidden) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => void probe(), 8000);
    };
    const probe = async () => {
      if (controller.signal.aborted || document.hidden) return;
      try {
        const status = await requestAccountOperation('socialInboxWebhookStatusRead', {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (status.changeToken !== token) {
          refreshPassive();
          return;
        }
      } catch {
        // Keep the visible thread; the next poll or manual refresh can recover.
      }
      schedule();
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timeout);
        timeout = undefined;
      } else {
        void probe();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    schedule();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      controller.abort();
      clearTimeout(timeout);
    };
  }, [scope, token, busy, refreshPassive, zernioDisabled]);

  return {
    data,
    error: scope && list.error ? socialInboxError(list.error) : undefined,
    loading: Boolean(scope) && (list.isPending || list.isFetchingNextPage),
    hasNextPage: list.hasNextPage,
    isFetching: list.isFetching,
    isFetchingNextPage: list.isFetchingNextPage,
    nextPageError: scope && list.nextPageError ? socialInboxError(list.nextPageError) : undefined,
    fetchNextPage: list.fetchNextPage,
    nextPageRequiresRefresh,
    refresh,
  };
}

export type SocialInboxState = ReturnType<typeof useSocialInbox>;

interface MessagePageState {
  messages: SocialInboxMessage[];
  cursor?: string | null;
  loadedOlder: boolean;
}

const EMPTY_MESSAGES: SocialInboxMessage[] = [];
const historyUnavailable = (error: unknown) => [
  'integration_changed', 'integration_disabled', 'inbox_access_unavailable',
  'inbox_account_unavailable', 'inbox_conversation_unavailable',
  'login_required', 'request_not_allowed',
].includes((error as Partial<ApiContractError> | undefined)?.code ?? '');

function combineMessages(
  older: readonly SocialInboxMessage[],
  newer: readonly SocialInboxMessage[],
): SocialInboxMessage[] {
  const messages = new Map(older.map((message) => [message.id, message]));
  for (const message of newer) messages.set(message.id, message);
  return Array.from(messages.values()).sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? ''));
}

function updateMessageHistory(
  fresh: SocialInboxMessages,
  previous: MessagePageState | undefined,
  cursor?: string,
): MessagePageState {
  if (cursor) {
    // Newer authoritative data beats a duplicate row from an older response.
    return {
      messages: combineMessages(fresh.messages, previous?.messages ?? EMPTY_MESSAGES),
      cursor: fresh.nextCursor === cursor ? null : fresh.nextCursor,
      loadedOlder: true,
    };
  }

  // A terminal head response covers the whole history and may remove old rows.
  if (!previous?.loadedOlder || !fresh.nextCursor || !fresh.messages.length) {
    return {
      messages: combineMessages(EMPTY_MESSAGES, fresh.messages),
      cursor: fresh.nextCursor,
      loadedOlder: false,
    };
  }

  // The head is authoritative in its observed timestamp window. A row that
  // moved beyond the head when new messages arrived is still part of history.
  // Keep ties and unknown timestamps conservatively: the provider's cursor
  // may split equal times; matching fresh IDs still replace old values.
  const boundary = fresh.messages.reduce<string | undefined>((oldest, item) => {
    const when = item.sentAt ?? undefined;
    return when && (!oldest || when < oldest) ? when : oldest;
  }, undefined);
  const preserved = previous.messages.filter((item) => !boundary || !item.sentAt || item.sentAt <= boundary);
  return {
    messages: combineMessages(preserved, fresh.messages),
    cursor: previous.cursor,
    loadedOlder: true,
  };
}

export function useSocialInboxMessages(
  accountId: string | undefined,
  conversationId: string | undefined,
) {
  const queryClient = useQueryClient();
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const enabled = Boolean(accountId && conversationId && getActiveCacheScopeKey());
  const queryKey = useMemo(
    () => queryKeys.social.messages(scope, accountId ?? '', conversationId ?? ''),
    [scope, accountId, conversationId],
  );
  const key = JSON.stringify(queryKey);
  const inFlight = useRef<{ key: string; controller: AbortController } | null>(null);
  const [paging, setPaging] = useState<{ key: string; pending: boolean; error?: unknown }>();
  const read = useCallback(async (signal: AbortSignal, cursor?: string) => {
    const fresh = await requestAccountOperation('socialInboxMessagesRead', {
      body: { accountId: accountId!, conversationId: conversationId!, cursor },
      signal,
    });
    signal.throwIfAborted();
    if (getMemoryCacheScope() !== scope) throw new DOMException('Chat cache scope changed', 'AbortError');
    return fresh;
  }, [accountId, conversationId, scope]);
  const query = useQuery({
    queryKey,
    enabled,
    ...cachePolicies.socialHistory,
    refetchOnWindowFocus: false,
    retry: (failures, error) => !historyUnavailable(error) && failures < 1,
    queryFn: async ({ signal }) => {
      try {
        const fresh = await read(signal);
        return updateMessageHistory(fresh, queryClient.getQueryData<MessagePageState>(queryKey));
      } catch (error) {
        if (!signal.aborted && getMemoryCacheScope() === scope && historyUnavailable(error)) {
          // Past content cannot survive an explicit loss of provider/channel access.
          queryClient.setQueryData<MessagePageState>(queryKey, { messages: [], loadedOlder: false });
        }
        throw error;
      }
    },
  });

  useEffect(() => {
    setPaging(undefined);
    return () => {
      if (inFlight.current?.key === key) {
        inFlight.current.controller.abort();
        inFlight.current = null;
      }
    };
  }, [key]);

  const loadMore = useCallback(() => {
    const cursor = queryClient.getQueryData<MessagePageState>(queryKey)?.cursor;
    if (!enabled || !cursor || inFlight.current || getMemoryCacheScope() !== scope) return;
    const controller = new AbortController();
    const pending = { key, controller };
    inFlight.current = pending;
    setPaging({ key, pending: true });
    void read(controller.signal, cursor).then(
      (fresh) => {
        if (controller.signal.aborted || inFlight.current !== pending || getMemoryCacheScope() !== scope) return;
        const previous = queryClient.getQueryState<MessagePageState>(queryKey);
        // A concurrent head refresh can invalidate this older cursor.
        if (previous?.data?.cursor === cursor) {
          queryClient.setQueryData(queryKey, updateMessageHistory(fresh, previous.data, cursor),
            { updatedAt: previous.dataUpdatedAt });
        }
        setPaging({ key, pending: false });
      },
      (error: unknown) => {
        if (controller.signal.aborted || inFlight.current !== pending || getMemoryCacheScope() !== scope) return;
        if (historyUnavailable(error) && queryClient.getQueryData(queryKey)) {
          queryClient.setQueryData<MessagePageState>(queryKey, { messages: [], loadedOlder: false });
        }
        setPaging({ key, pending: false, error });
      },
    ).finally(() => {
      if (inFlight.current === pending) inFlight.current = null;
    });
  }, [enabled, key, queryClient, queryKey, read, scope]);

  const currentPaging = paging?.key === key ? paging : undefined;
  const error = currentPaging?.error ?? query.error;
  const unavailable = historyUnavailable(error);
  return {
    messages: enabled && !unavailable ? (query.data?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
    loading: enabled && (query.isPending || currentPaging?.pending === true),
    initialLoading: enabled && query.isPending,
    refreshing: enabled && query.isFetching && Boolean(query.data),
    error: error ? socialInboxError(error) : undefined,
    more: enabled && !unavailable && Boolean(query.data?.cursor),
    loadMore,
    retry: () => {
      if (currentPaging?.error) setPaging(undefined);
      if (currentPaging?.error && !unavailable && query.data?.cursor) loadMore();
      else void query.refetch();
    },
  };
}
