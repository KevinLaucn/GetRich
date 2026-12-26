import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { cachePolicies, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { readTranslationPreferences, translationPreferencesKey } from '@/services/translation';

export function useTranslationPreferences(enabled: boolean) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const queryKey = [...translationPreferencesKey, scope] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readTranslationPreferences(signal),
    ...cachePolicies.userPreferences,
    enabled,
    retry: false,
  });
  return { query, queryKey, scope };
}
