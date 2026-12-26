import { useState, useSyncExternalStore } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import {
  runTextTranslation,
  translationError,
  translationPreferencesKey,
  type TranslationPreferences,
} from '@/services/translation';

/**
 * Manual-only translation. No text is sent on mount/hover/refresh. TanStack
 * Query coalesces simultaneous clicks and reuses the exact source/preferences
 * result in memory; the key is not in any persistent-cache allowlist.
 */
export function useTextTranslation({
  identity,
  text,
  enabled,
  preferences,
  preferencesLoading,
  refreshPreferences,
}: {
  identity: string;
  text: string;
  enabled: boolean;
  preferences?: TranslationPreferences;
  preferencesLoading?: boolean;
  refreshPreferences?: () => void;
}) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const client = useQueryClient();
  const available = enabled && Boolean(text.trim());
  const queryKey = [
    'account',
    'text-translation',
    scope,
    identity,
    text,
    preferences?.provider,
    preferences?.targetLanguage,
    preferences?.aiProviderId,
    preferences?.aiModelId,
  ] as const;
  const viewKey = JSON.stringify(queryKey);
  const [view, setView] = useState<{ key: string; shown: boolean; error?: string } | null>(null);
  const shown = view?.key === viewKey && view.shown;
  const result = useQuery({
    queryKey,
    queryFn:
      available && preferences
        ? async ({ signal }) => {
            const response = await runTextTranslation({ text }, signal);
            // A preference change elsewhere cannot be cached under the old target.
            if (
              response.targetLanguage !== preferences.targetLanguage ||
              response.provider !== preferences.provider
            ) {
              void client.invalidateQueries({
                queryKey: [...translationPreferencesKey, scope],
                exact: true,
              });
              throw Object.assign(new Error('Translation settings changed'), {
                code: 'settings_changed',
              });
            }
            return response;
          }
        : skipToken,
    enabled: false,
    staleTime: Infinity,
    gcTime: 15 * 60_000,
    retry: false,
  });
  const busy = available && result.isFetching;
  const disabled = busy || Boolean(preferencesLoading);
  function toggle() {
    if (!available || disabled) return;
    if (shown && result.data) {
      setView({ key: viewKey, shown: false });
      return;
    }
    if (!preferences) {
      setView({ key: viewKey, shown: true, error: '暂时无法读取翻译设置，请重试。' });
      refreshPreferences?.();
      return;
    }
    setView({ key: viewKey, shown: true });
    if (!result.data) void result.refetch();
  }
  return {
    available,
    shown: Boolean(available && shown && result.data),
    translatedText: available && shown ? (result.data?.translatedText ?? null) : null,
    busy,
    disabled,
    error:
      available && shown
        ? view?.error || (result.isError ? translationError(result.error) : '')
        : '',
    toggle,
  };
}
