import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useInfiniteList } from '@/hooks/list';
import {
  broadcastQueryInvalidation,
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
  type ChannelConnection,
  type ChatConnectionsResponse,
  type ChatConnectionMessagesResponse,
  type ChatProviderKind,
  type ChatConversation,
  type ChatMessage,
  type ChatChannel,
  type SocialInboxConfiguration,
  type SocialInboxConversation,
  type SocialInboxList,
  type SocialInboxMessage,
  type SocialInboxMessages,
} from '@/services/http-client';
import { connectionPrecondition, fetchChatConnections, fetchConnectionConversations, fetchChatHistory, setChatStar, waitForChatChange } from '@/services/chat';
import { broadcastChatDirectoryChange, chatPollingInterval, chatTransportOpen, chatTransportVersion,
  refreshChatConnection, refreshChatKeys, requestChatSync, subscribeChatTransport } from '@/services/chat/cache';
import { chatCapabilities, chatProviderLabel } from '@/services/chat/capabilities';
import {
  canAppendHistory,
  initialChatPage,
  readChatPage,
  type ChatPageProgress,
  type ChatPageResult,
} from '@/services/chat/pagination';
import { integrationStatuses } from '@/services/integrations/connection-state';

const EMPTY_CONNECTIONS: ChannelConnection[] = [];
const EMPTY_PROVIDERS: ChatProviderKind[] = [];

export function useChatConnections(enabled = true, poll = true) {
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const scopeKey = getActiveCacheScopeKey() || 'default';
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => queryKeys.social.connections(scopeKey, memoryScope), [scopeKey, memoryScope]);
  const query = useQuery<ChatConnectionsResponse>({
    queryKey,
    enabled,
    staleTime: cachePolicies.integrationLifecycle.staleTime,
    gcTime: cachePolicies.integrationLifecycle.gcTime,
    refetchOnWindowFocus: true,
    refetchInterval: enabled && poll ? 30000 : false,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const res = await fetchChatConnections(signal);
        signal.throwIfAborted();
        const previous = queryClient.getQueryData<ChatConnectionsResponse>(queryKey)?.connections ?? EMPTY_CONNECTIONS;
        const changed = res.connections.filter((row) => connectionUsable(row) && previous.some((old) =>
          connectionIdentity(old) === connectionIdentity(row) && row.changeRevision !== old.changeRevision));
        if (changed.length) {
          void refreshChatKeys(changed.flatMap((row) => [
            queryKeys.social.connectionInboxScope(scopeKey, row.connectionId),
            queryKeys.social.connectionMessagesScope(scopeKey, row.connectionId),
          ]), queryClient);
        }
        const retired = previous.filter((old) => connectionUsable(old) && !res.connections.some((current) =>
          connectionUsable(current) && connectionIdentity(current) === connectionIdentity(old)));
        // Remove old-authority data, rather than merely hiding it behind a
        // disabled connection selector. Never remove the incoming scope.
        for (const connection of retired) {
          const keys = [
            queryKeys.social.connectionInboxScope(scopeKey, connection.connectionId),
            queryKeys.social.connectionMessagesScope(scopeKey, connection.connectionId),
            queryKeys.social.participantScope(scopeKey, connection.connectionId),
          ];
          await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
          signal.throwIfAborted();
          if (getMemoryCacheScope() !== memoryScope) throw new DOMException('Chat scope changed', 'AbortError');
          keys.forEach((queryKey) => queryClient.removeQueries({ queryKey }));
        }
        return res;
      } catch (error) {
        if (!signal.aborted && getMemoryCacheScope() === memoryScope && historyUnavailable(error)) {
          const keys = [
            queryKeys.social.connectionInboxScope(scopeKey),
            queryKeys.social.connectionMessagesScope(scopeKey),
            queryKeys.social.participantScope(scopeKey),
          ];
          await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
          if (!signal.aborted && getMemoryCacheScope() === memoryScope) keys.forEach((queryKey) => queryClient.removeQueries({ queryKey }));
        }
        throw error;
      }
    },
  });

  const retired = historyUnavailable(query.error);
  return {
    connections: enabled && !retired ? (query.data?.connections ?? EMPTY_CONNECTIONS) : EMPTY_CONNECTIONS,
    unavailableProviders: enabled ? query.data?.unavailableProviders ?? EMPTY_PROVIDERS : EMPTY_PROVIDERS,
    loading: enabled && query.isPending,
    error: enabled ? query.error : null,
    available: enabled && Boolean(query.data) && !retired,
    unsupported: enabled && !query.data && (query.error as Partial<ApiContractError> | null)?.status === 404,
    reload: query.refetch,
  };
}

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
      broadcastQueryInvalidation(queryKey);
      broadcastChatDirectoryChange();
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
  if (code === 'inbox_access_unavailable') return '无法读取私信，请检查对应渠道服务商的消息权限。';
  if (code === 'integration_changed') return '渠道配置已更新，请刷新后重试。';
  if (code === 'inbox_page_changed') return '分页期间会话列表已变化，请刷新后继续。';
  if (code === 'integration_disabled') return '该服务或聊天渠道已暂停，请先启用后再试。';
  if (code === 'provider_limit') return '渠道服务商暂时限流，请稍后刷新。';
  if (code === 'inbox_conversation_unavailable') return '此会话已不可用，请刷新会话列表。';
  if (code === 'inbox_account_unavailable') return '有账号已不可用或不属于当前渠道，请重新加载后选择。';
  if (code === 'inbox_account_limit_exceeded') return '全局最多只能选择 8 个聊天收件账号。';
  if (code === 'chat_quote_unavailable') return '原消息已删除或不可引用，请取消引用后再发送。';
  if (code === 'inbox_reply_window_closed') return '普通回复时限已过，请等待客户再次发来消息。';
  if (code === 'inbox_reply_unconfirmed') return '发送结果未确认。先刷新核对；原文重试会沿用同一发送编号。';
  if (code === 'inbox_reply_conflict') return '上一笔发送仍可能在处理。请刷新核对，再用原文重试。';
  if (code === 'inbox_reply_terminal_refused') return '平台已明确拒绝这次发送；修改内容或确认限制后可再次发送。';
  if (code === 'provider_preflight_unavailable') return '暂时无法验证渠道状态，本次未提交发送。';
  if (code === 'inbox_reply_refused') return '平台未接受这条回复，请检查渠道限制后重试。';
  if (code === 'chat_permission_denied') return '渠道权限不足，请核对授权范围后重试。';
  if (code === 'chat_capability_unsupported') return '该渠道暂不支持此操作。';
  return '暂时无法读取聊天渠道，请重试。';
}

export function socialReplyFailure(error: unknown, provider?: ChatProviderKind): { message: string; definitelyNotSent: boolean } {
  const { code } = (error ?? {}) as Partial<ApiContractError>;
  const definitelyNotSent = [
    'chat_quote_unavailable',
    'inbox_reply_window_closed',
    'inbox_reply_refused',
    'inbox_reply_terminal_refused',
    'provider_preflight_unavailable',
    'inbox_conversation_unavailable',
    'inbox_access_unavailable',
    'invalid_request',
    'login_required',
    'request_not_allowed',
    'provider_limit',
    'chat_capability_unsupported',
    'chat_unauthorized',
    'chat_permission_denied',
    'integration_disabled',
  ].includes(code ?? '');
  if (code === 'invalid_request') return { message: '回复格式不符合要求，请检查文字、引用和快捷回复后再发送。', definitelyNotSent };
  if (provider === 'wechat_ilink' && code === 'inbox_reply_window_closed') {
    return { message: '微信回复窗口已关闭，请用绑定的微信再发一条消息。', definitelyNotSent };
  }
  const message = definitelyNotSent || code === 'inbox_reply_conflict'
    ? socialInboxError(error)
    : socialInboxError({ code: 'inbox_reply_unconfirmed' });
  return { message, definitelyNotSent };
}

function useLegacySocialInbox(scope: string | null) {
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
  const nextPageRequiresRefresh = requiresRefresh(list.nextPageError);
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

export type WorkspaceChatChannel = Exclude<ChatChannel, 'website'> | 'web';
export type WorkspaceChatAccount = { id: string; label: string; channel: WorkspaceChatChannel; legacyId?: string; unreadCounts?: boolean; };
export type WorkspaceChatConversation = Omit<SocialInboxConversation, 'channel'> & {
  starred?: boolean;
  channel: WorkspaceChatChannel;
  connection?: ChannelConnection;
  displayNumber?: number;
  presence?: 'online' | 'offline';
  providerLabel?: string;
  unreadCounts?: boolean;
};
type WorkspaceInbox = Omit<SocialInboxList, 'accounts' | 'conversations'> & {
  accounts: WorkspaceChatAccount[];
  conversations: WorkspaceChatConversation[];
  unavailableProviders?: ChatProviderKind[];
};

export const connectionAuthority = (connection: ChannelConnection) =>
  JSON.stringify([connection.connectionId, connection.authGeneration]);
export const connectionIdentity = (connection: ChannelConnection) =>
  JSON.stringify([connection.connectionId, connection.authGeneration, connection.configurationRevision]);
export { connectionPrecondition };
const connectionUsable = (connection: ChannelConnection) => connection.enabled &&
  connection.authorizationState === 'authorized' &&
  (connection.connectionState === 'connected' ||
    (connection.provider === 'meta' && connection.channel === 'instagram' &&
      connection.connectionState === 'pending_verification'));
const workspaceChannel = (channel: ChatChannel): WorkspaceChatChannel => channel === 'website' ? 'web' : channel;

interface ConnectionListState extends ChatPageProgress {
  items: ChatConversation[];
  unreadOffset?: number;
}
const requiresRefresh = (error: unknown) => ['integration_changed', 'inbox_page_changed', 'invalid_request'].includes(
  (error as Partial<ApiContractError> | undefined)?.code ?? '');
const timestamp = (value: string) => Date.parse(value) || 0;
const mergeConversations = (earlier: readonly ChatConversation[], later: readonly ChatConversation[]) => {
  const rows = new Map(earlier.map((row) => [row.externalThreadKey, row]));
  later.forEach((row) => rows.set(row.externalThreadKey, row));
  return [...rows.values()].sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt) ||
    a.externalThreadKey.localeCompare(b.externalThreadKey));
};

function useChatTransportRecovery(recover: () => void) {
  useSyncExternalStore(subscribeChatTransport, chatTransportVersion);
  const open = chatTransportOpen();
  const state = useRef({ open, seenOpen: open });
  const callback = useRef(recover);
  callback.current = recover;
  useEffect(() => {
    const previous = state.current;
    if (previous.open === open) return;
    state.current = { open, seenOpen: previous.seenOpen || open };
    if (previous.seenOpen && !document.hidden && document.hasFocus()) callback.current();
  }, [open]);
}

function useChatChanges(enabled: boolean) {
  useSyncExternalStore(subscribeChatTransport, chatTransportVersion);
  const open = chatTransportOpen();
  const memory = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || open) return;
    const controller = new AbortController();
    const { signal } = controller;
    let cursor: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let waiting = false;
    async function wait() {
      if (waiting || signal.aborted || memory !== getMemoryCacheScope() || document.hidden) return;
      waiting = true;
      clearTimeout(timer);
      try {
        const change = await waitForChatChange(cursor, signal);
        const scope = getActiveCacheScopeKey();
        if (!scope || signal.aborted || memory !== getMemoryCacheScope()) return;
        if (cursor !== change.cursor) {
          cursor = change.cursor;
          await queryClient.invalidateQueries({ queryKey: queryKeys.social.connections(scope) });
        }
      } catch (error) {
        if (signal.aborted || historyUnavailable(error) || (error as {status?: number}).status === 404) return;
        timer = setTimeout(wait, 5000);
        return;
      } finally {
        waiting = false;
      }
      if (!signal.aborted) timer = setTimeout(wait, 100);
    }
    void wait();
    document.addEventListener('visibilitychange', wait);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wait);
    };
  }, [enabled, open, memory, queryClient]);
}

export function useSocialInbox(
  scope: string | null,
  contactConnections?: (connection: ChannelConnection) => boolean,
) {
  const conn = useChatConnections(Boolean(scope), !contactConnections);
  // Contact panels observe the same per-connection pages without starting a
  // second change stream or falling back to an unscoped provider inbox.
  useChatChanges(!contactConnections && conn.available && conn.connections.some((row) => row.changeRevision !== undefined));
  // An explicit missing endpoint is the only legacy fallback. Configuration,
  // authorization and provider errors must not route a reply via another API.
  const legacy = useLegacySocialInbox(!contactConnections && conn.unsupported ? scope : null);
  const queryClient = useQueryClient();
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const integrationSnapshot = useSyncExternalStore(integrationStatuses.subscribe, integrationStatuses.getSnapshot);
  const zernioDisabled = integrationSnapshot.zernio?.data?.state === 'disabled';
  const active = useMemo(() => conn.connections.filter((connection) =>
    connectionUsable(connection) && !(connection.provider === 'zernio' && zernioDisabled)
    && (!contactConnections || contactConnections(connection))),
    [conn.connections, zernioDisabled, contactConnections]);
  const providerLabels = useMemo(() => {
    const kinds = new Map<ChatChannel, Set<ChatProviderKind>>();
    for (const connection of active) {
      const providers = kinds.get(connection.channel) ?? new Set();
      providers.add(connection.provider);
      kinds.set(connection.channel, providers);
    }
    return new Map(active.map((connection) => [connection.connectionId,
      (kinds.get(connection.channel)?.size ?? 0) > 1 ? chatProviderLabel(connection.provider) : undefined]));
  }, [active]);
  const streams = useMemo(() => active.flatMap((connection) =>
    (chatCapabilities(connection).listArchived ? [false, true] : [false]).map((archived) => ({
      connection, archived,
      key: queryKeys.social.connectionInbox(scope ?? '', connection.connectionId, connectionIdentity(connection), archived, memoryScope),
    }))), [active, memoryScope, scope]);
  useChatTransportRecovery(() => {
    if (!contactConnections && scope && conn.available) void refreshChatKeys([queryKeys.social.connectionInboxScope(scope)], queryClient);
  });
  const streamQueries = useQueries({
    queries: streams.map((stream) => ({
      queryKey: stream.key,
      ...cachePolicies.socialInbox,
      enabled: Boolean(scope && conn.available),
      retry: false,
      refetchInterval: () => contactConnections ? false : chatPollingInterval(stream.connection.connectionId),
      refetchOnWindowFocus: true,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ConnectionListState> => {
        try {
          // Acknowledgements do not reorder older website or Cloud API threads.
          // Reconcile already loaded unread rows with the next head request.
          const loaded = queryClient.getQueryData<ConnectionListState>(stream.key);
          const unread = loaded?.loadedOlder && stream.connection.changeRevision !== undefined &&
            (chatCapabilities(stream.connection).internalMarkRead ||
              (stream.connection.provider === 'meta' && stream.connection.channel === 'whatsapp'))
            ? loaded.items.flatMap((row) => row.unreadCount && row.conversationId ? [row.conversationId] : [])
            : [];
          const offset = loaded?.unreadOffset && loaded.unreadOffset < unread.length ? loaded.unreadOffset : 0;
          const end = offset + 1000;
          const { page, first, progress } = await readChatPage((cursor) => {
            signal.throwIfAborted();
            return fetchConnectionConversations({
              ...connectionPrecondition(stream.connection), archived: stream.archived, cursor,
              ...(!cursor && unread.length ? { trackedUnread: unread.slice(offset, end) } : {}),
            }, signal);
          });
          signal.throwIfAborted();
          const previous = queryClient.getQueryData<ConnectionListState>(stream.key);
          // A refreshed head may have moved by more than an entire page.
          // Reusing the old tail cursor would permanently skip the unseen gap.
          const oldIds = new Set(previous?.items.map((item) => item.externalThreadKey));
          const overlap = page.items.some((item) => oldIds.has(item.externalThreadKey));
          if (!previous?.loadedOlder || !progress.cursor || !page.items.length || !overlap) {
            return { items: page.items, ...progress };
          }
          const boundary = page.items.reduce((oldest, item) => Math.min(timestamp(item.updatedAt), oldest), timestamp(page.items[0].updatedAt));
          return {
            items: mergeConversations(previous.items.filter((item) => timestamp(item.updatedAt) <= boundary)
              .map((item) => {
                const count = item.conversationId ? first.unreadCounts?.[item.conversationId] : undefined;
                return count === undefined ? item : { ...item, unreadCount: count };
              }), page.items),
            cursor: previous.cursor, loadedOlder: true, seenCursors: previous.seenCursors,
            unreadOffset: end < unread.length ? end : 0,
          };
        } catch (error) {
          if (!signal.aborted && historyUnavailable(error)) {
            queryClient.setQueryData<ConnectionListState>(stream.key, { items: [], ...initialChatPage });
          }
          throw error;
        }
      },
    })),
    combine: (results) => results.map(({ data, error, isError, isFetching, isPending }) =>
      ({ data, error, isError, isFetching, isPending })),
  });
  const [paging, setPaging] = useState<{ scope: string; busy?: boolean; errors?: Record<string, unknown> }>();
  const pageScope = JSON.stringify([memoryScope, streams.map((stream) => stream.key)]);
  const pending = useRef<string | null>(null);
  const pageScopeRef = useRef(pageScope);
  pageScopeRef.current = pageScope;
  const pageErrors = paging?.scope === pageScope ? paging.errors : undefined;
  const nextPageError = Object.values(pageErrors ?? {})[0];
  const nextPageRequiresRefresh = requiresRefresh(nextPageError);
  const isFetchingNextPage = paging?.scope === pageScope && Boolean(paging.busy);
  const fetchNextPage = async (targetConnectionId?: string) => {
    if (!scope || pending.current === pageScope) return;
    pending.current = pageScope;
    setPaging({ scope: pageScope, busy: true, errors: pageErrors });
    try {
      const selected = streams.filter((stream) => !targetConnectionId || stream.connection.connectionId === targetConnectionId);
      const results = await Promise.allSettled(selected.map(async (stream) => {
        const state = queryClient.getQueryData<ConnectionListState>(stream.key);
        if (!state?.cursor) return;
        const cursor = state.cursor;
        const result = await queryClient.fetchQuery({
          queryKey: [...stream.key, 'page', cursor],
          gcTime: 0, staleTime: 0, retry: false,
          queryFn: ({ signal }) => readChatPage((next) => {
            signal.throwIfAborted();
            return fetchConnectionConversations({
              ...connectionPrecondition(stream.connection), archived: stream.archived, cursor: next,
            }, signal);
          }, state),
        }).catch(async (error: unknown) => {
          if (historyUnavailable(error) && pageScopeRef.current === pageScope && getMemoryCacheScope() === memoryScope) {
            const related = streams.filter((item) => item.connection.connectionId === stream.connection.connectionId);
            await Promise.all(related.map((item) => queryClient.cancelQueries({ queryKey: item.key, exact: true })));
            if (pageScopeRef.current === pageScope && getMemoryCacheScope() === memoryScope) {
              for (const item of related) queryClient.setQueryData<ConnectionListState>(item.key,
                { items: [], ...initialChatPage });
              void conn.reload();
            }
          }
          if (historyUnavailable(error) || queryClient.getQueryData(stream.key) === state) throw error;
        });
        if (!result || pageScopeRef.current !== pageScope || getMemoryCacheScope() !== memoryScope ||
          queryClient.getQueryData(stream.key) !== state) return;
        queryClient.setQueryData<ConnectionListState>(stream.key, {
          ...state, ...result.progress,
          items: mergeConversations(result.page.items, state.items),
        });
      }));
      if (pageScopeRef.current === pageScope) {
        const errors = { ...pageErrors };
        selected.forEach((stream) => delete errors[stream.connection.connectionId]);
        results.forEach((result, index) => {
          if (result.status === 'rejected') errors[selected[index].connection.connectionId] = result.reason;
        });
        setPaging({ scope: pageScope, errors });
      }
    } finally {
      if (pending.current === pageScope) pending.current = null;
    }
  };
  const refresh = (targetConnectionId?: string) => {
    if (!scope) return;
    void conn.reload();
    const targetError = targetConnectionId ? pageErrors?.[targetConnectionId] : nextPageError;
    const listKeys = contactConnections
      ? active.map((connection) => queryKeys.social.connectionInboxScope(scope, connection.connectionId))
      : [queryKeys.social.connectionInboxScope(scope, targetConnectionId)];
    const historyKeys = contactConnections ? [] : [queryKeys.social.connectionMessagesScope(scope, targetConnectionId)];
    if (requiresRefresh(targetError)) {
      const errors = { ...pageErrors };
      if (targetConnectionId) delete errors[targetConnectionId];
      else Object.keys(errors).forEach((id) => delete errors[id]);
      setPaging({ scope: pageScope, errors });
      listKeys.forEach((queryKey) => void queryClient.resetQueries({ queryKey }));
      void refreshChatKeys(historyKeys, queryClient);
    } else {
      void refreshChatKeys([...listKeys, ...historyKeys], queryClient);
    }
  };
  const setStar = async (connection: ChannelConnection, thread: string, starred: boolean) => {
    const related = streams.filter((s) => connectionIdentity(s.connection) === connectionIdentity(connection));
    if (!related.length || getMemoryCacheScope() !== memoryScope) throw new Error('integration_changed');
    await setChatStar(connection, thread, starred);
    if (getMemoryCacheScope() !== memoryScope || pageScopeRef.current !== pageScope) return;
    // A head refresh alone cannot update a starred row on an older loaded page.
    for (const { key } of related) {
      await queryClient.cancelQueries({ queryKey: key, exact: true });
      if (getMemoryCacheScope() !== memoryScope || pageScopeRef.current !== pageScope) return;
      queryClient.setQueryData<ConnectionListState>(key, (prev) => prev && ({
        ...prev, items: prev.items.map((item) => item.externalThreadKey === thread ? { ...item, starred } : item),
      }));
    }
    refreshChatConnection(connection.connectionId);
  };
  const getConnectionPage = (routePrefix: string): ConnectionPageState => {
    const connection = conn.connections.find((item) => item.connectionId === routePrefix)
      ?? conn.connections.find((item) => item.provider === 'zernio' && item.providerAccountId === routePrefix);
    const id = connection?.connectionId;
    const queries = streams.flatMap((stream, index) => stream.connection.connectionId === id ? [streamQueries[index]] : []);
    const pagingError = id && pageErrors?.[id];
    return {
      connectionId: id,
      available: Boolean(connection && active.some((item) => item.connectionId === id)),
      loading: conn.loading || queries.some((query) => query.isPending || query.isFetching),
      hasNextPage: queries.some((query) => Boolean(query.data?.cursor)),
      error: pagingError ? socialInboxError(pagingError) : undefined,
      requiresRefresh: requiresRefresh(pagingError),
      partialFailure: queries.some((query) => query.isError),
    };
  };
  const data = useMemo<WorkspaceInbox | undefined>(() => {
    if (!conn.available) return undefined;
    const byId = new Map<string, WorkspaceChatConversation>();
    streams.forEach(({ connection }, index) => {
      const query = streamQueries[index];
      if (historyUnavailable(query.error)) return;
      for (const row of query.data?.items ?? []) {
        if (row.connectionId !== connection.connectionId || row.provider !== connection.provider || row.channel !== connection.channel) continue;
        const countsKnown = chatCapabilities(connection).unreadCounts && row.unreadCountKnown !== false;
        const projected: WorkspaceChatConversation = {
          accountId: connection.connectionId, id: row.externalThreadKey, connection,
          name: row.channel === 'instagram'
            ? row.participantName?.trim() || row.participantUsername?.trim().replace(/^@/, '') || '访客'
            : row.participantName ?? '访客',
          preview: row.lastMessagePreview ?? '',
          accountUsername: row.accountDisplayName ?? connection.displayName,
          archived: row.archived, starred: row.starred, unread: countsKnown && row.unreadCount > 0,
          unreadCount: countsKnown ? row.unreadCount : undefined,
          unreadCounts: countsKnown, updatedAt: row.updatedAt,
          providerLabel: providerLabels.get(connection.connectionId),
          channel: workspaceChannel(row.channel), participantPicture: row.participantAvatar,
          participantId: row.participantId, participantUsername: row.participantUsername,
          displayNumber: row.displayNumber ?? undefined,
          presence: connection.capabilities.presence ? row.presence ?? undefined : undefined,
        };
        const key = JSON.stringify([projected.accountId, projected.id]);
        const previous = byId.get(key);
        if (!previous || timestamp(projected.updatedAt) > timestamp(previous.updatedAt) ||
            (timestamp(projected.updatedAt) === timestamp(previous.updatedAt) && !projected.archived)) {
          byId.set(key, projected);
        }
      }
    });
    return {
      accounts: active.map((connection) => ({
        id: connection.connectionId, channel: workspaceChannel(connection.channel),
        label: providerLabels.get(connection.connectionId)
          ? `${connection.displayName} · ${providerLabels.get(connection.connectionId)}` : connection.displayName,
        unreadCounts: chatCapabilities(connection).unreadCounts,
        legacyId: connection.provider === 'zernio' ? connection.providerAccountId : undefined,
      })),
      conversations: [...byId.values()].sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt) ||
        a.accountId.localeCompare(b.accountId) || a.id.localeCompare(b.id)),
      truncated: false,
      unavailableProviders: conn.unavailableProviders,
      failedAccountIds: [...new Set(streams.filter((_, index) => streamQueries[index].isError).map((stream) => stream.connection.connectionId))],
    };
  }, [conn.available, conn.unavailableProviders, active, providerLabels, streams, streamQueries]);
  if (!contactConnections && conn.unsupported) return legacy;
  const firstError = conn.error ?? (streamQueries.length && streamQueries.every((query) => query.isError) ? streamQueries[0].error : null);
  return {
    data,
    error: scope && firstError ? socialInboxError(firstError) : undefined,
    loading: Boolean(scope && (conn.loading || streamQueries.some((query) => query.isPending) || isFetchingNextPage)),
    hasNextPage: streamQueries.some((query) => Boolean(query.data?.cursor)),
    isFetching: conn.loading || streamQueries.some((query) => query.isFetching) || Boolean(isFetchingNextPage),
    isFetchingNextPage: Boolean(isFetchingNextPage),
    nextPageError: nextPageError ? socialInboxError(nextPageError) : undefined,
    fetchNextPage,
    nextPageRequiresRefresh,
    refresh,
    getConnectionPage,
    setStar,
  };
}

export interface ConnectionPageState {
  connectionId?: string;
  available: boolean;
  loading: boolean;
  hasNextPage: boolean;
  error?: string;
  requiresRefresh: boolean;
  partialFailure: boolean;
}
export type SocialInboxState = Omit<ReturnType<typeof useLegacySocialInbox>, 'data' | 'fetchNextPage' | 'refresh'> & {
  data?: WorkspaceInbox;
  fetchNextPage(connectionId?: string): Promise<void>;
  refresh(connectionId?: string): void;
  getConnectionPage?(routePrefix: string): ConnectionPageState;
  setStar?(connection: ChannelConnection, thread: string, starred: boolean): Promise<void>;
};

type WorkspaceChatMessage = SocialInboxMessage & { messageId?: string | null; direction?: ChatMessage['direction']; attachments?: ChatMessage['attachments'];
  interaction?: ChatMessage['interaction']; canQuote?: boolean; echo?: boolean;
};
type ChatHistoryMeta = Pick<ChatConnectionMessagesResponse, 'replyWindow' | 'historyEpoch'>;
type WorkspaceChatMessages = Omit<SocialInboxMessages, 'messages'> & ChatHistoryMeta & { messages: WorkspaceChatMessage[] };
interface MessagePageState extends ChatHistoryMeta, ChatPageProgress {
  messages: WorkspaceChatMessage[];
}

const EMPTY_MESSAGES: WorkspaceChatMessage[] = [];
const historyUnavailable = (error: unknown) => [
  'integration_changed', 'integration_disabled', 'inbox_access_unavailable',
  'inbox_account_unavailable', 'inbox_conversation_unavailable',
  'login_required', 'request_not_allowed', 'chat_unauthorized', 'chat_permission_denied', 'chat_connection_unverified',
].includes((error as Partial<ApiContractError> | undefined)?.code ?? '');

function combineMessages(
  older: readonly WorkspaceChatMessage[],
  newer: readonly WorkspaceChatMessage[],
): WorkspaceChatMessage[] {
  const messages = new Map(older.map((message) => [message.id, message]));
  // Preserve the server's cursor order for ties. In particular Cloud API
  // timestamps have second precision and wamids are not ordered by time.
  for (const message of newer) {
    const prior = messages.get(message.id);
    messages.delete(message.id);
    messages.set(message.id, retainReceipt(prior, message));
  }
  return Array.from(messages.values()).sort((a, b) => timestamp(a.sentAt ?? '') - timestamp(b.sentAt ?? ''));
}

// An upstream history replica can lag a previously observed receipt. Keep
// terminal evidence only within the same scoped conversation, never old text.
function retainReceipt(prior: WorkspaceChatMessage | undefined, message: WorkspaceChatMessage): WorkspaceChatMessage {
  if (!prior || message.deliveryStatus === 'deleted') return message;
  // A retraction can arrive on either side of a page boundary, even without
  // the original sender. Never restore the body from a stale duplicate.
  if (prior.deliveryStatus === 'deleted') return prior;
  if (!prior.outgoing || !message.outgoing) return message;
  const status = message.deliveryStatus;
  if (status === 'read' || status === 'played') return message;
  const observed = prior.deliveryStatus;
  if (observed === 'read' || observed === 'played' ||
      (status !== 'delivered' && (observed === 'delivered' || observed === 'failed'))) {
    return { ...message, deliveryStatus: observed };
  }
  return message;
}

function updateMessageHistory(
  { first, page, progress }: ChatPageResult<WorkspaceChatMessages>,
  previous: MessagePageState | undefined,
): MessagePageState {
  if (progress.loadedOlder) {
    // Newer authoritative data beats a duplicate row from an older response.
    return {
      replyWindow: previous?.replyWindow,
      historyEpoch: previous?.historyEpoch,
      messages: combineMessages(page.messages, previous?.messages ?? EMPTY_MESSAGES),
      ...progress,
    };
  }

  // A withdrawal can affect any previously loaded page, outside the head.
  // Restart from the authoritative head instead of retaining stale content.
  const known = new Map(previous?.messages.map((item) => [item.id, item]));
  const fresh = page.messages.map((item) => retainReceipt(known.get(item.id), item));
  const overlap = fresh.some((item) => known.has(item.id));
  if (!previous?.loadedOlder || previous.historyEpoch !== first.historyEpoch ||
      !progress.cursor || !fresh.length || !overlap) {
    return {
      replyWindow: first.replyWindow,
      historyEpoch: first.historyEpoch,
      messages: combineMessages(EMPTY_MESSAGES, fresh),
      ...progress,
    };
  }

  // The head is authoritative in its observed timestamp window. A row that
  // moved beyond the head when new messages arrived is still part of history.
  // Keep ties and unknown timestamps conservatively: the provider's cursor
  // may split equal times; matching fresh IDs still replace old values.
  const boundary = fresh.reduce<number | undefined>((oldest, item) => {
    if (!item.sentAt) return oldest;
    const when = timestamp(item.sentAt);
    return oldest === undefined || when < oldest ? when : oldest;
  }, undefined);
  const preserved = previous.messages.filter((item) => boundary === undefined || !item.sentAt || timestamp(item.sentAt) <= boundary);
  return {
    replyWindow: first.replyWindow,
    historyEpoch: first.historyEpoch,
    messages: combineMessages(preserved, fresh),
    cursor: previous.cursor,
    seenCursors: previous.seenCursors,
    loadedOlder: true,
  };
}

export function useSocialInboxMessages(
  accountId: string | undefined,
  conversationId: string | undefined,
  connection?: ChannelConnection,
) {
  const queryClient = useQueryClient();
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const enabled = Boolean(accountId && conversationId && getActiveCacheScopeKey());
  const queryKey = useMemo(
    () => connection
      ? queryKeys.social.connectionMessages(getActiveCacheScopeKey() ?? '', connection.connectionId, conversationId ?? '', connectionIdentity(connection), scope)
      : queryKeys.social.messages(scope, accountId ?? '', conversationId ?? ''),
    [scope, accountId, conversationId, connection],
  );
  const key = JSON.stringify(queryKey);
  const inFlight = useRef<{ key: string; controller: AbortController } | null>(null);
  const [paging, setPaging] = useState<{ key: string; pending: boolean; error?: unknown; failedAtUpdate?: number }>();
  const read = useCallback((signal: AbortSignal, previous?: ChatPageProgress) =>
    readChatPage<WorkspaceChatMessages>(async (cursor) => {
      signal.throwIfAborted();
      const fresh: WorkspaceChatMessages = await fetchChatHistory({
        connection, accountId: accountId!, id: conversationId!,
      }, signal, cursor);
      signal.throwIfAborted();
      if (getMemoryCacheScope() !== scope) throw new DOMException('Chat cache scope changed', 'AbortError');
      return connection && !connection.capabilities.historyPagination ? { ...fresh, nextCursor: null } : fresh;
    }, previous), [accountId, conversationId, scope, connection]);
  useChatTransportRecovery(() => {
    if (connection && enabled) void refreshChatKeys([queryKey], queryClient);
  });
  const instagram = enabled && connection?.provider === 'meta' && connection.channel === 'instagram';
  useEffect(() => {
    if (!instagram) return;
    // Desktop windows can lose focus without becoming hidden. A fast return
    // or reconnection happens inside the cache freshness window, even when a
    // webhook was missed. Recheck only the open thread and its own inbox.
    let away = document.hidden || !navigator.onLine;
    const pause = () => { away = true; };
    const resume = () => {
      if (document.hidden || !navigator.onLine) return pause();
      if (!away || getMemoryCacheScope() !== scope) return;
      away = false;
      const workspace = getActiveCacheScopeKey();
      if (!workspace) return;
      requestChatSync();
      void refreshChatKeys([queryKey, queryKeys.social.connectionInboxScope(workspace, connection.connectionId)], queryClient);
    };
    window.addEventListener('blur', pause);
    window.addEventListener('offline', pause);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.removeEventListener('blur', pause);
      window.removeEventListener('offline', pause);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [instagram, connection?.connectionId, scope, queryKey, queryClient]);
  const query = useQuery({
    queryKey,
    enabled,
    ...cachePolicies.socialHistory,
    refetchOnWindowFocus: Boolean(connection),
    refetchInterval: connection && enabled ? () => chatPollingInterval(connection.connectionId) : false,
    retry: (failures, error) => !historyUnavailable(error) && !requiresRefresh(error) && failures < 1,
    queryFn: async ({ signal }) => {
      try {
        const fresh = await read(signal);
        return updateMessageHistory(fresh, queryClient.getQueryData<MessagePageState>(queryKey));
      } catch (error) {
        if (!signal.aborted && getMemoryCacheScope() === scope && historyUnavailable(error)) {
          // Past content cannot survive an explicit loss of provider/channel access.
          queryClient.setQueryData<MessagePageState>(queryKey, { messages: [], ...initialChatPage });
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
    const base = queryClient.getQueryData<MessagePageState>(queryKey);
    if (!enabled || !base?.cursor || inFlight.current || getMemoryCacheScope() !== scope) return;
    const controller = new AbortController();
    const pending = { key, controller };
    inFlight.current = pending;
    setPaging({ key, pending: true });
    void read(controller.signal, base).then(
      (fresh) => {
        if (controller.signal.aborted || inFlight.current !== pending || getMemoryCacheScope() !== scope) return;
        const previous = queryClient.getQueryState<MessagePageState>(queryKey);
        // A replacement head can reuse the same token for a different page.
        if (previous && canAppendHistory(base, previous)) {
          if (base.historyEpoch !== fresh.first.historyEpoch || base.historyEpoch !== fresh.page.historyEpoch) {
            // A retraction raced this continuation. Clear the scoped snapshot
            // before refetching; the old cursor can no longer extend it.
            void queryClient.resetQueries({ queryKey, exact: true });
          } else {
            queryClient.setQueryData(queryKey, updateMessageHistory(fresh, base),
              { updatedAt: previous.dataUpdatedAt });
          }
        }
        setPaging({ key, pending: false });
      },
      (error: unknown) => {
        if (controller.signal.aborted || inFlight.current !== pending || getMemoryCacheScope() !== scope) return;
        const current = queryClient.getQueryData(queryKey);
        if (current && historyUnavailable(error)) {
          void queryClient.cancelQueries({ queryKey, exact: true });
          queryClient.setQueryData<MessagePageState>(queryKey, { messages: [], ...initialChatPage });
        } else if (current !== base) {
          setPaging({ key, pending: false });
          return;
        }
        setPaging({ key, pending: false, error,
          failedAtUpdate: queryClient.getQueryState(queryKey)?.dataUpdateCount });
      },
    ).finally(() => {
      if (inFlight.current === pending) inFlight.current = null;
    });
  }, [enabled, key, queryClient, queryKey, read, scope]);

  // A denied continuation must hide old data immediately, but must not mask
  // a later successful head refresh under the same authorization.
  const currentPaging = paging?.key === key && (!paging.error ||
    paging.failedAtUpdate === queryClient.getQueryState(queryKey)?.dataUpdateCount) ? paging : undefined;
  const error = currentPaging?.error ?? query.error;
  const unavailable = historyUnavailable(error);
  // Accepted provider receipts are a transient view overlay, not stored
  // history. Match on the real remote message ID and retire on observation.
  const [accepted, setAccepted] = useState<Record<string, WorkspaceChatMessage[]>>({});
  const acceptedAuthority = connection ? connectionAuthority(connection) : accountId;
  const acceptedKey = JSON.stringify([scope, acceptedAuthority, conversationId, query.data?.historyEpoch]);
  useEffect(() => {
    setAccepted({});
  }, [scope, acceptedAuthority]);
  useEffect(() => {
    const authoritative = new Set(query.data?.messages.map((message) => message.id));
    setAccepted((previous) => {
      const old = previous[acceptedKey];
      if (!old) return previous;
      const next = unavailable ? [] : old.filter((message) => !authoritative.has(message.id));
      if (next.length === old.length) return previous;
      return { ...previous, [acceptedKey]: next };
    });
  }, [acceptedKey, query.data?.messages, unavailable]);
  const messages = useMemo(() => {
    if (!enabled || unavailable) return EMPTY_MESSAGES;
    const page = query.data?.messages ?? EMPTY_MESSAGES;
    const receipts = accepted[acceptedKey];
    return receipts?.length ? combineMessages(receipts, page) : page;
  }, [accepted, enabled, acceptedKey, query.data?.messages, unavailable]);
  const recordAccepted = (message: WorkspaceChatMessage) => {
    if (getMemoryCacheScope() !== scope || !enabled || unavailable) return;
    setAccepted((previous) => ({ ...previous, [acceptedKey]: combineMessages(previous[acceptedKey] ?? EMPTY_MESSAGES, [message]) }));
  };
  return {
    messages,
    recordAccepted,
    replyWindow: query.data?.replyWindow,
    latestInboundId: query.data?.messages.findLast((message) =>
      message.direction === 'inbound' && message.deliveryStatus !== 'deleted')?.id,
    latestAuthoritativeMessageId: query.data?.messages.at(-1)?.messageId,
    loading: enabled && (query.isPending || currentPaging?.pending === true),
    initialLoading: enabled && query.isPending,
    refreshing: enabled && query.isFetching && Boolean(query.data),
    error: (error as Partial<ApiContractError> | undefined)?.code === 'inbox_page_changed'
      ? '历史消息分页已变化，请重试以刷新记录。' : error ? socialInboxError(error) : undefined,
    more: enabled && !unavailable && !requiresRefresh(error) && Boolean(query.data?.cursor),
    loadMore,
    retry: () => {
      if (currentPaging?.error) setPaging(undefined);
      if (requiresRefresh(error)) {
        // Keep the accepted rows and receipts visible until a new head arrives.
        queryClient.setQueryData<MessagePageState>(queryKey, (old) => old && { ...old, ...initialChatPage });
        void query.refetch();
      } else if (currentPaging?.error && !unavailable && query.data?.cursor) loadMore();
      else void query.refetch();
    },
  };
}
