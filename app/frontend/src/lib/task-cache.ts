import { appQueryClient, broadcastQueryInvalidation, getMemoryCacheScope, queryKeys } from './query-client.ts';

// All task mutations use these shared cache domains. CRM detail contains
// recent tasks and pending counts; CRM snapshot/mail/files do not.
export function invalidateTaskQueries(scope = getMemoryCacheScope()): void {
  if (scope !== getMemoryCacheScope()) return;
  for (const key of [queryKeys.tasks.all, ['crm', 'tasks'], ['crm', 'detail']] as const) {
    void appQueryClient.invalidateQueries({ queryKey: key });
    broadcastQueryInvalidation(key);
  }
}
