import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getActiveLiveCacheOwner, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { usesAccountApi } from '@/services/auth/account-session';
import { toolsApi, toolsSettingsKey } from '@/services/tools';

export function useToolsSettings(active = true) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope, getMemoryCacheScope);
  const eligible = active && usesAccountApi && Boolean(getActiveLiveCacheOwner());
  const query = useQuery({
    queryKey: toolsSettingsKey(scope),
    queryFn: ({ signal }) => toolsApi.getSettings(signal),
    enabled: eligible,
    staleTime: 60_000,
    retry: false,
    refetchInterval: false,
    refetchOnWindowFocus: true,
  });
  return { ...query, eligible, scope };
}
