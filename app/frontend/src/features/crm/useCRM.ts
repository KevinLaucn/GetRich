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
  isError?: boolean;
  error?: unknown;
  isServerBacked?: boolean;
  retry?: () => void;
}

const EMPTY_SERVER_SNAPSHOT: CrmDataSnapshot = {
  sources: [],
  levels: [],
  contacts: [],
  companies: [],
};

export function useCRM(
  key: string | null = null,
  profile?: CrmDataProfile | null,
  accountEmail?: string | null,
  refreshSources = false,
): UseCrmResult {
  const snapshot = useCallback(() => readCRM(key), [key]);
  const browserSnapshot = useSyncExternalStore(subscribeCRM, snapshot, snapshot);
  const mode = profile !== undefined ? resolveCrmMode(profile) : 'browser';
  const scope = crmScopeKey();

  const query = useQuery({
    queryKey: queryKeys.crm.snapshot(scope),
    queryFn: ({ signal }) => fetchCrmSnapshot(profile, accountEmail, signal),
    enabled: mode === 'live',
    refetchOnMount: refreshSources ? 'always' : true,
    refetchOnWindowFocus: refreshSources ? 'always' : undefined,
    staleTime: cachePolicies.crmList.staleTime,
    gcTime: cachePolicies.crmList.gcTime,
  });

  if (mode === 'live') {
    const serverSnapshot =
      query.data && query.data.source === 'server'
        ? query.data.snapshot
        : EMPTY_SERVER_SNAPSHOT;
    return {
      ...serverSnapshot,
      isLoading: query.isLoading,
      isError: query.isError,
      error: query.error,
      isServerBacked: true,
      retry: () => void query.refetch(),
    };
  }
  return {
    ...browserSnapshot,
    isLoading: false,
    isError: false,
    isServerBacked: false,
  };
}
