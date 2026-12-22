import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useInfiniteList } from '@/hooks/list';
import {
  cachePolicies,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  queryKeys,
  readPersistentCache,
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
  const [revision, setRevision] = useState(0);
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
  });

  const { invalidate } = list;
  const refresh = useCallback(() => {
    setRevision((value) => value + 1);
    if (scope) {
      void invalidate();
    }
  }, [invalidate, scope]);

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
          refresh();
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
  }, [scope, token, busy, refresh, zernioDisabled]);

  return {
    data,
    error: scope && list.error ? socialInboxError(list.error) : undefined,
    loading: Boolean(scope) && (list.isPending || list.isFetchingNextPage),
    hasNextPage: list.hasNextPage,
    isFetchingNextPage: list.isFetchingNextPage,
    fetchNextPage: list.fetchNextPage,
    revision,
    refresh,
  };
}

export type SocialInboxState = ReturnType<typeof useSocialInbox>;

interface MessagePageState {
  key: string;
  messages: SocialInboxMessage[];
  loaded: boolean;
  cursor?: string | null;
  failedCursor?: string | null;
  error?: string;
  loadedOlder?: boolean;
}

export function useSocialInboxMessages(
  accountId: string | undefined,
  conversationId: string | undefined,
  revision: number,
) {
  const key = accountId && conversationId ? JSON.stringify([accountId, conversationId]) : '';
  const [page, setPage] = useState<MessagePageState>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const load = useCallback((cursor?: string) => {
    if (!key || !accountId || !conversationId || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    void requestAccountOperation('socialInboxMessagesRead', {
      body: { accountId, conversationId, cursor },
      signal: controller.signal,
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        setPage((previous) => {
          const messages = new Map<string, SocialInboxMessage>();
          const current = previous?.key === key ? previous : undefined;
          if (current && (cursor || current.loadedOlder)) {
            for (const message of current.messages) messages.set(message.id, message);
          }
          for (const message of result.messages) messages.set(message.id, message);
          return {
            key,
            messages: Array.from(messages.values()).sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? '')),
            loaded: true,
            cursor: !cursor && current?.loadedOlder ? current.cursor : result.nextCursor,
            failedCursor: undefined,
            loadedOlder: Boolean(cursor || current?.loadedOlder),
          };
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPage((previous) => ({
          ...(previous?.key === key ? previous : { key, messages: [], loaded: false }),
          failedCursor: cursor ?? null,
          error: socialInboxError(error),
        }));
      },
    ).finally(() => {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusy(false);
      }
    });
  }, [key, accountId, conversationId]);
  useEffect(() => {
    if (!key) {
      setPage(undefined);
      setBusy(false);
      return;
    }
    load();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [key, load, revision]);
  const current = page?.key === key ? page : undefined;
  const loading = !!key && (!current || busy);
  return {
    messages: current?.messages ?? [],
    loading,
    initialLoading: loading && !current?.loaded,
    error: current?.error,
    more: Boolean(current?.cursor),
    loadMore: () => { if (current?.cursor) load(current.cursor); },
    retry: () => load(current?.failedCursor ?? undefined),
  };
}
