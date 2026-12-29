import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appQueryClient,
  clearSessionQueryCache,
  disposeQuerySyncChannel,
  getMemoryCacheScope,
  queryKeys,
  setActiveCacheScope,
} from '../../app/frontend/src/lib/query-client.ts';
import { invalidateTaskQueries } from '../../app/frontend/src/lib/task-cache.ts';

test('task mutations refresh task projections and CRM follow-up flags without refetching mail or files', () => {
  setActiveCacheScope({ accountEmail: 'task-coherence@example.test' });
  const touched = [
    queryKeys.tasks.list('scope'),
    queryKeys.tasks.summary('scope'),
    queryKeys.tasks.detail('scope', 'task'),
    queryKeys.crm.tasks('scope', 'contact', 'contact'),
    queryKeys.crm.detail('scope', 'contact', 'contact'),
    queryKeys.crm.snapshot('scope'),
  ];
  const untouched = [
    queryKeys.crm.mail('scope', 'contact', 'contact'),
    queryKeys.crm.files('scope', 'contact', 'contact'),
  ];
  try {
    for (const key of [...touched, ...untouched]) appQueryClient.setQueryData(key, {});
    invalidateTaskQueries();
    for (const key of touched) assert.equal(appQueryClient.getQueryState(key)?.isInvalidated, true);
    for (const key of untouched) assert.equal(appQueryClient.getQueryState(key)?.isInvalidated, false);

    // A delayed mutation completion from an earlier login must not invalidate
    // the new session's queries.
    const oldScope = getMemoryCacheScope();
    setActiveCacheScope({ accountEmail: 'new-task-coherence@example.test' });
    const fresh = queryKeys.tasks.summary('new-scope');
    appQueryClient.setQueryData(fresh, {});
    invalidateTaskQueries(oldScope);
    assert.equal(appQueryClient.getQueryState(fresh)?.isInvalidated, false);
  } finally {
    clearSessionQueryCache();
    disposeQuerySyncChannel();
  }
});
