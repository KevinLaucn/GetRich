import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** Revalidate precisely the visible reader after a committed archive change.
 * A pending initial read may predate the commit, so merely joining is not a
 * freshness proof. An old scope/target may not restart data reads. */
export async function refreshCommittedMailReader(
  client: QueryClient,
  key: QueryKey,
  isCurrent: () => boolean,
): Promise<void> {
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey: key, exact: true });
  if (!query || !isCurrent()) return;
  if (query.state.fetchStatus === 'fetching' && query.state.data === undefined) {
    await query.promise?.catch(() => {});
  }
  if (!isCurrent() || cache.find({ queryKey: key, exact: true }) !== query) return;
  await client.invalidateQueries({ queryKey: key, exact: true, type: 'active' }, { cancelRefetch: true });
}
