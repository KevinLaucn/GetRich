import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getActiveLiveCacheOwner,
  getMemoryCacheScope,
  subscribeCacheScope,
} from '@/lib/query-client';
import { usesAccountApi } from '@/services/auth/account-session';
import { webdavApi, webdavSettingsKey } from '@/services/webdav';

export function useWebDavSettings(active = true) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope, getMemoryCacheScope);
  const eligible = active && usesAccountApi && Boolean(getActiveLiveCacheOwner());
  const query = useQuery({
    queryKey: webdavSettingsKey(scope),
    queryFn: ({ signal }) => webdavApi.getSettings(false, signal),
    enabled: eligible,
    staleTime: 60_000,
    retry: false,
    refetchInterval: false,
    refetchOnWindowFocus: true,
  });
  return { ...query, eligible, scope };
}
