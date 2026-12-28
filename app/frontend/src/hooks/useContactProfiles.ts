import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { CrmIdentityKey, CrmResolvedIdentity } from '@/generated/api/types.gen';
import { cachePolicies, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import { crmScopeKey, resolveCrmIdentitiesApi } from '@/services/crm';
import { contactBatches, contactIdentityToken } from '@/services/contact-identity';

type Profiles = Record<string, Pick<CrmResolvedIdentity, 'name' | 'contactId'>>;

function combineProfiles(results: { data?: Profiles; isError: boolean }[]): Profiles {
  return Object.assign({}, ...results.map((result) => result.isError ? {} : result.data));
}

export function useContactProfiles(keys: CrmIdentityKey[], authority: string) {
  const memory = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const batches = useMemo(() => contactBatches(keys), [keys]);
  return useQueries({
    queries: batches.map((identities) => ({
      queryKey: [...queryKeys.crm.all, 'resolve', crmScopeKey(), memory, authority, identities],
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Profiles> => {
        const { matches } = await resolveCrmIdentitiesApi(identities, signal);
        const profiles: Profiles = {};
        for (const { index, contactId, name } of matches) {
          const key = identities[index];
          if (key) profiles[contactIdentityToken(key)] = { contactId, name };
        }
        return profiles;
      },
      ...cachePolicies.crmDetail,
      retry: false,
    })),
    combine: combineProfiles,
  });
}
