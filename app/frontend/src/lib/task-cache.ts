import {
  appQueryClient,
  broadcastQueryInvalidation,
  getMemoryCacheScope,
  queryKeys,
} from './query-client.ts';

// Task changes affect CRM detail counts and the directory follow-up filter.
export function invalidateTaskQueries(scope = getMemoryCacheScope()): void {
  if (scope !== getMemoryCacheScope()) return;
  for (const key of [
    queryKeys.tasks.all,
    ['crm', 'tasks'],
    ['crm', 'detail'],
    ['crm', 'snapshot'],
  ] as const) {
    void appQueryClient.invalidateQueries({ queryKey: key });
    broadcastQueryInvalidation(key);
  }
}
