import { useCallback, useEffect, useRef, useState } from 'react';
import {
  requestAccountOperation,
  type ApiContractError,
  type SocialInboxList,
  type SocialInboxMessage,
} from '@/services/http-client';

export function socialInboxError(error: unknown): string {
  const { code } = (error ?? {}) as Partial<ApiContractError>;
  if (code === 'inbox_access_unavailable') return '无法读取私信，请检查 Zernio 的消息权限。';
  if (code === 'integration_changed') return '渠道配置已更新，请刷新后重试。';
  if (code === 'provider_limit') return 'Zernio 暂时限流，请稍后刷新。';
  if (code === 'inbox_conversation_unavailable') return '此会话已不可用，请刷新会话列表。';
  if (code === 'inbox_account_unavailable') return '有账号已不可用，请重新加载后选择。';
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
  const [state, setState] = useState<{ scope: string; data?: SocialInboxList; error?: string }>();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!scope) {
      setState(undefined);
      return;
    }
    const controller = new AbortController();
    setBusy(true);
    void requestAccountOperation('socialInboxRead', { signal: controller.signal }).then(
      (data) => {
        if (!controller.signal.aborted) setState({ scope, data });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setState((previous) => ({
            scope,
            data: previous?.scope === scope ? previous.data : undefined,
            error: socialInboxError(error),
          }));
        }
      },
    ).finally(() => {
      if (!controller.signal.aborted) setBusy(false);
    });
    return () => controller.abort();
  }, [scope, revision]);
  const current = scope && state?.scope === scope ? state : undefined;
  const token = current?.data?.webhookChangeToken;
  useEffect(() => {
    if (!scope || !token || busy) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    const probe = async () => {
      if (!document.hidden) {
        try {
          const status = await requestAccountOperation('socialInboxWebhookStatusRead', { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (status.changeToken !== token) {
            refresh();
            return;
          }
        } catch {
          // Keep the visible thread; the next poll or manual refresh can recover.
        }
      }
      if (!controller.signal.aborted) timeout = setTimeout(() => void probe(), 8000);
    };
    timeout = setTimeout(() => void probe(), 8000);
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [scope, token, busy, refresh]);
  return { data: current?.data, error: current?.error, loading: !!scope && (!current || busy), revision, refresh };
}

export type SocialInboxState = ReturnType<typeof useSocialInbox>;

interface MessagePageState {
  key: string;
  messages: SocialInboxMessage[];
  loaded: boolean;
  cursor?: string | null;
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
            loadedOlder: Boolean(cursor || current?.loadedOlder),
          };
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPage((previous) => ({
          ...(previous?.key === key ? previous : { key, messages: [], loaded: false }),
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
    retry: () => load(current?.cursor ?? undefined),
  };
}
