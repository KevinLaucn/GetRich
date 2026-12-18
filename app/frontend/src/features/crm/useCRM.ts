import { useCallback, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { readCRM, subscribeCRM, type CrmDataSnapshot } from './crm-browser-store.ts';
import {
  crmScopeKey,
  fetchCrmSnapshot,
  resolveCrmMode,
  type CrmDataProfile,
} from '@/services/crm';
import { cachePolicies, queryKeys } from '@/lib/query-client';

export interface UseCrmResult extends CrmDataSnapshot {
  isLoading?: boolean;
  isServerBacked?: boolean;
}

export function useCRM(
  key: string | null = null,
  profile?: CrmDataProfile | null,
  accountEmail?: string | null,
): UseCrmResult {
  const snapshot = useCallback(() => readCRM(key), [key]);
  const browserSnapshot = useSyncExternalStore(subscribeCRM, snapshot, snapshot);
  const mode = profile !== undefined ? resolveCrmMode(profile) : 'browser';
  const scope = crmScopeKey();

  const query = useQuery({
    queryKey: queryKeys.crm.snapshot(scope),
    queryFn: ({ signal }) => fetchCrmSnapshot(profile, accountEmail, signal),
    enabled: mode === 'live',
    staleTime: cachePolicies.mailList.staleTime,
    gcTime: cachePolicies.mailList.gcTime,
  });

  if (mode === 'live' && query.data && query.data.source === 'server') {
    return {
      ...query.data.snapshot,
      isLoading: query.isLoading,
      isServerBacked: true,
    };
  }
  return {
    ...browserSnapshot,
    isLoading: mode === 'live' && query.isLoading,
    isServerBacked: false,
  };
}
