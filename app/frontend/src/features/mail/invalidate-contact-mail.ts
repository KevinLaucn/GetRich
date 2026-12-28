import { appQueryClient, getActiveCacheScopeKey, getMemoryCacheScope, queryKeys } from '@/lib/query-client';

export function invalidateContactMail(scope = getMemoryCacheScope()) {
  if (scope !== getMemoryCacheScope()) return;
  return appQueryClient.invalidateQueries({
    queryKey: [...queryKeys.crm.all, 'mail', getActiveCacheScopeKey() || 'default'],
  });
}
