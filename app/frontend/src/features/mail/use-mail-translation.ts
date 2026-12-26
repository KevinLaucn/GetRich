import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { cachePolicies, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import {
  readMailTranslation,
  runMailTranslation,
  type MailTranslationMessageIdentity,
  type MailTranslationPreferences,
} from '@/services/mail-translation';

import {
  translationError,
  translationPreferencesKey,
  translationProviderLabels,
} from '@/services/translation';
import { useTranslationPreferences } from '@/hooks/translation/useTranslationPreferences';

export const mailTranslationKeys = {
  preferences: translationPreferencesKey,
  message: (scope: string) => ['mail-translation', 'message', scope] as const,
};
export { useTranslationPreferences as useMailTranslationPreferences };
export const mailTranslationProviderLabels = translationProviderLabels;
export const mailTranslationError = (error: unknown, code?: string | null) =>
  translationError(error, code, 'mail');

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
