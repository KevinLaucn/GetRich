import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { cachePolicies, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import {
  readMailTranslation,
  readMailTranslationPreferences,
  runMailTranslation,
  type MailTranslationMessageIdentity,
  type MailTranslationPreferences,
} from '@/services/mail-translation';

export const mailTranslationKeys = {
  preferences: ['mail-translation', 'preferences'] as const,
  message: (scope: string) => ['mail-translation', 'message', scope] as const,
};

export function useMailTranslationPreferences(enabled: boolean) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const queryKey = [...mailTranslationKeys.preferences, scope] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readMailTranslationPreferences(signal),
    ...cachePolicies.userPreferences,
    enabled,
    retry: false,
  });
  return { query, queryKey, scope };
}

export const mailTranslationProviderLabels = {
  google: 'Google Translate',
  ai: 'AI 翻译（系统模型）',
} satisfies Record<MailTranslationPreferences['provider'], string>;

const translationErrors: Record<string, string> = {
  empty_text: '此邮件没有可翻译的正文。',
  source_missing: '暂时没有可用的邮件正文。请加载正文后重试。',
  source_changed: '邮件正文已更新，请重新翻译。',
  text_too_long: '这封邮件太长，暂时无法翻译全文。',
  missing_configuration: '翻译服务尚未配置，请前往服务连接。',
  integration_disabled: '所选翻译服务已停用，请前往服务连接启用。',
  invalid_key: '翻译服务未通过授权，请前往服务连接检查密钥。',
  insufficient_access: '翻译服务权限不足，请前往服务连接检查配置。',
  rate_limited: '翻译服务暂时达到限额，请稍后重试。',
  provider_limit: '翻译服务暂时达到限额，请稍后重试。',
  mail_translation_disabled: '邮件翻译已关闭。',
  settings_changed: '邮件翻译设置已变更，请重试。',
  mail_cursor_expired: '邮件标识已过期，请返回列表重新打开。',
  configuration_unverified: 'AI 翻译尚未验证，请前往服务连接测试配置。',
  translation_incomplete: '未收到完整译文，原文不受影响。请稍后重试。',
  translation_refused: '翻译服务未能处理这封邮件，可切回原文。',
  provider_unavailable: '翻译服务暂时不可用，原文不受影响。',
};

export function mailTranslationError(error: unknown, code?: string | null): string {
  const knownCode =
    code ??
    (typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '');
  return Object.hasOwn(translationErrors, knownCode)
    ? translationErrors[knownCode]
    : '暂时无法翻译，原文不受影响。';
}

// Poll only the already queued result, while the reader is open. Returning to
// the letter starts a new read but does not enqueue or retry a provider call.
const pendingPollMs = 2_500;
const pendingWatchMs = 30_000;
const translationFreshMs = 15_000;

export function useMailTranslation({
  identity,
  preferences,
  open,
  demoText,
  revision,
}: {
  identity?: MailTranslationMessageIdentity;
  preferences?: MailTranslationPreferences;
  open: boolean;
  demoText?: string | null;
  revision?: string | null;
}) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const enabled = Boolean(open && identity && preferences?.enabled);
  const queryKey = [
    ...mailTranslationKeys.message(scope),
    identity?.accountId,
    identity?.threadId,
    identity?.messageId,
    preferences?.targetLanguage,
    revision,
  ] as const;
  const scopeVersion = JSON.stringify(queryKey);
  const [view, setView] = useState({ key: '', shown: false });
  const shown = open && view.key === scopeVersion && view.shown;
  const [mutationError, setMutationError] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [watchPending, setWatchPending] = useState(true);
  const inFlight = useRef<AbortController | null>(null);
  const client = useQueryClient();
  const result = useQuery({
    queryKey,
    queryFn: identity ? ({ signal }) => readMailTranslation(identity, signal) : skipToken,
    ...cachePolicies.mailBody,
    staleTime: translationFreshMs,
    enabled,
    retry: false,
    refetchOnReconnect: enabled,
    refetchInterval: (query) =>
      enabled && !requesting && watchPending && query.state.data?.status === 'pending'
        ? pendingPollMs
        : false,
  });

  useEffect(() => {
    setView({ key: '', shown: false });
    setMutationError('');
    setRequesting(false);
    setWatchPending(true);
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [enabled, open, scopeVersion]);

  const status = enabled ? result.data?.status : undefined;
  useEffect(() => {
    if (status !== 'pending') return;
    const timer = window.setTimeout(() => setWatchPending(false), pendingWatchMs);
    return () => window.clearTimeout(timer);
  }, [scopeVersion, status]);

  async function request(retry = false) {
    if (!enabled || !identity || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setRequesting(true);
    setMutationError('');
    const isCurrent = () => !controller.signal.aborted && getMemoryCacheScope() === scope;
    try {
      if (!retry && (result.isFetching || !result.data)) {
        // A cached read may still be in flight on the first click. Join it so a
        // prepared result never creates another translation request.
        const current = await client.fetchQuery({
          queryKey,
          queryFn: ({ signal }) => readMailTranslation(identity, signal),
          ...cachePolicies.mailBody,
          staleTime: translationFreshMs,
          retry: false,
        });
        if (!isCurrent() || current.status !== 'missing' || current.translatedText) return;
      }
      await client.cancelQueries({ queryKey, exact: true });
      if (!isCurrent()) return;
      const next = await runMailTranslation({ ...identity, retry }, controller.signal);
      if (!isCurrent()) return;
      setWatchPending(true);
      client.setQueryData(queryKey, next);
    } catch (error) {
      if (isCurrent()) setMutationError(mailTranslationError(error));
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        if (isCurrent()) setRequesting(false);
      }
    }
  }

  const translatedText = identity
    ? enabled
      ? (result.data?.translatedText ?? null)
      : null
    : (demoText ?? null);
  const pending = enabled && status === 'pending';
  const error = enabled
    ? mutationError ||
      (status === 'failed'
        ? mailTranslationError(null, result.data?.errorCode)
        : result.isError
          ? '暂时无法读取译文，原文不受影响。'
          : '')
    : '';

  function toggle() {
    // Clicking a prepared translation changes only this view, never the provider.
    setView({ key: scopeVersion, shown: !shown });
    if (!shown && !translatedText && !pending && !error) void request();
  }

  function retry() {
    setView({ key: scopeVersion, shown: true });
    void request(true);
  }

  return {
    available: enabled || (!identity && open && Boolean(demoText)),
    shown,
    translatedText: shown ? translatedText : null,
    busy: requesting || pending,
    watchPending,
    error,
    canRetry: Boolean(enabled && !pending && !requesting && (error || translatedText)),
    canRefresh: Boolean(enabled && pending && !watchPending),
    retry,
    refresh: () => void result.refetch(),
    toggle,
  };
}
