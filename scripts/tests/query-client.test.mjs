import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryObserver } from '@tanstack/react-query';
import {
  PERSISTENT_CACHE_POLICIES,
  appQueryClient,
  broadcastQueryInvalidation,
  cachePolicies,
  clearSessionQueryCache,
  disposeQuerySyncChannel,
  formatCacheScopeKey,
  getCacheSessionGeneration,
  getUiViewState,
  invalidateMailAfterSend,
  persistentCacheStorageKey,
  queryKeys,
  readPersistentCache,
  resetPersistentCacheScopeForTests,
  setActiveCacheScope,
  setUiViewState,
  syncMailThreadUnreadCache,
  writePersistentCache,
} from '../../app/frontend/src/lib/query-client.ts';

test('queryKeys isolate scopes and normalize contact picture emails', () => {
  assert.notDeepEqual(
    queryKeys.mail.inbox('acc-1', 'inbox'),
    queryKeys.mail.inbox('acc-2', 'inbox'),
  );
  assert.notDeepEqual(
    queryKeys.integrations.lifecycle('ws-1'),
    queryKeys.integrations.lifecycle('ws-2'),
  );
  assert.deepEqual(
    queryKeys.mail.contactPicture('acc-1', '  Alice@Example.COM '),
    ['mail', 'acc-1', 'contactPicture', 'alice@example.com'],
  );
});

test('confirmed sends refresh active mail once and invalidate only the sender’s affected caches', async (t) => {
  const mail = queryKeys.mail;
  const inbox = mail.inbox('a', 'inbox');
  const sent = mail.inbox('a', 'sent', { search: 'order' });
  const thread = mail.thread('a', 't1');
  const total = [...mail.totalCount('a'), 'revision'];
  const unread = mail.unreadCount('a');
  const unrelated = [
    mail.inbox('b', 'sent'),
    mail.thread('b', 't1'),
    mail.totalCount('b'),
    mail.thread('a', 't2'),
    mail.contactPicture('a', 'a@example.com'),
  ];
  t.after(() => appQueryClient.clear());
  for (const key of [inbox, sent, thread, total, unread, ...unrelated]) {
    appQueryClient.setQueryData(key, 0);
  }
  const reads = [0, 0];
  for (const [index, queryKey] of [inbox, thread].entries()) {
    const observer = new QueryObserver(appQueryClient, {
      queryKey,
      queryFn: async () => ++reads[index],
    });
    t.after(observer.subscribe(() => {}));
  }

  await invalidateMailAfterSend('a');
  assert.deepEqual(reads, [1, 0]);
  for (const key of [sent, total, unread]) {
    assert.equal(appQueryClient.getQueryState(key).isInvalidated, true);
  }
  await invalidateMailAfterSend('a', 't1');
  assert.deepEqual(reads, [2, 1]);
  for (const key of unrelated) {
    assert.equal(appQueryClient.getQueryState(key).isInvalidated, false);
  }
});

test('syncMailThreadUnreadCache updates list cache and invalidates sidebar unread and total counts', async (t) => {
  const mail = queryKeys.mail;
  const inbox = mail.inbox('acc-1', 'inbox');
  const otherInbox = mail.inbox('acc-2', 'inbox');
  const unread = mail.unreadCount('acc-1');
  const sidebarCounts = [...mail.totalCount('acc-1'), 'sidebar-v2'];
  const otherUnread = mail.unreadCount('acc-2');
  t.after(() => appQueryClient.clear());

  appQueryClient.setQueryData(inbox, {
    pages: [{ threads: [{ id: 't-1', unread: true }, { id: 't-2', unread: true }] }],
    pageParams: [null],
  });
  appQueryClient.setQueryData(otherInbox, {
    pages: [{ threads: [{ id: 't-1', unread: true }] }],
    pageParams: [null],
  });
  appQueryClient.setQueryData(unread, 5);
  appQueryClient.setQueryData(sidebarCounts, { junkUnreadCount: 1, trashUnreadCount: 2 });
  appQueryClient.setQueryData(otherUnread, 9);

  await syncMailThreadUnreadCache({
    accountId: 'acc-1',
    threadId: 't-1',
    unread: false,
    patchList: false,
    refetchLists: 'none',
  });
  assert.equal(appQueryClient.getQueryData(inbox).pages[0].threads[0].unread, true);

  await syncMailThreadUnreadCache({
    accountId: 'acc-1',
    threadId: 't-1',
    unread: false,
    refetchLists: 'none',
  });
  assert.equal(appQueryClient.getQueryData(inbox).pages[0].threads[0].unread, false);
  assert.equal(appQueryClient.getQueryData(inbox).pages[0].threads[1].unread, true);
  assert.equal(appQueryClient.getQueryData(otherInbox).pages[0].threads[0].unread, true);
  assert.equal(appQueryClient.getQueryState(inbox).isInvalidated, true);
  assert.equal(appQueryClient.getQueryState(unread).isInvalidated, true);
  assert.equal(appQueryClient.getQueryState(sidebarCounts).isInvalidated, true);
  assert.equal(appQueryClient.getQueryState(otherUnread).isInvalidated, false);
});

test('cachePolicies define bounded staleTime and gcTime per data domain', () => {
  assert.ok(cachePolicies.staticConfig.staleTime > cachePolicies.mailList.staleTime);
  assert.ok(cachePolicies.jobStatus.staleTime < cachePolicies.userPreferences.staleTime);
  assert.equal(cachePolicies.mailPreload.staleTime, cachePolicies.mailDetail.staleTime);
  assert.ok(cachePolicies.mailPreload.gcTime < cachePolicies.mailDetail.gcTime);
  for (const policy of Object.values(cachePolicies)) {
    assert.ok(Number.isFinite(policy.staleTime) && policy.staleTime >= 0);
    assert.ok(Number.isFinite(policy.gcTime) && policy.gcTime >= policy.staleTime);
  }
});

test('clearSessionQueryCache clears cached data and broadcasts only non-sensitive control messages', () => {
  const posted = [];
  const originalBroadcast = globalThis.BroadcastChannel;

  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.listeners = new Set();
    }
    addEventListener(type, fn) {
      if (type === 'message') this.listeners.add(fn);
    }
    postMessage(message) {
      posted.push(message);
      for (const fn of this.listeners) fn({ data: message });
    }
    close() {
      this.listeners.clear();
    }
  }

  globalThis.BroadcastChannel = MockBroadcastChannel;
  disposeQuerySyncChannel();

  try {
    appQueryClient.setQueryData(queryKeys.account.session(), { email: 'admin@example.com' });
    assert.deepEqual(appQueryClient.getQueryData(queryKeys.account.session()), {
      email: 'admin@example.com',
    });

    broadcastQueryInvalidation(['mail', 'acc-1', 'unreadCount']);
    broadcastQueryInvalidation([{ secret: 'should-not-post' }]);
    clearSessionQueryCache(true);

    assert.equal(appQueryClient.getQueryData(queryKeys.account.session()), undefined);
    assert.deepEqual(posted, [
      { type: 'invalidate', key: ['mail', 'acc-1', 'unreadCount'] },
      { type: 'clear' },
    ]);
  } finally {
    disposeQuerySyncChannel();
    globalThis.BroadcastChannel = originalBroadcast;
  }
});

test('a peer logout rejects late cache writes and forgets view state without rebroadcasting', (t) => {
  const originalBroadcast = globalThis.BroadcastChannel;
  const originalStorage = globalThis.localStorage;
  const peer = new EventTarget();
  const posted = [];
  const writes = [];
  disposeQuerySyncChannel();
  globalThis.BroadcastChannel = class {
    addEventListener = peer.addEventListener.bind(peer);
    postMessage(message) { posted.push(message); }
    close() {}
  };
  globalThis.localStorage = { setItem: (key) => writes.push(key) };
  t.after(() => {
    disposeQuerySyncChannel();
    globalThis.BroadcastChannel = originalBroadcast;
    globalThis.localStorage = originalStorage;
    resetPersistentCacheScopeForTests();
    appQueryClient.clear();
  });

  const scope = { accountEmail: 'test@example.com', dataSource: 'live' };
  setActiveCacheScope(scope);
  const key = formatCacheScopeKey(scope);
  const before = getCacheSessionGeneration();
  setUiViewState('chat:query', 'old search');
  appQueryClient.setQueryData(queryKeys.account.session(), scope);
  broadcastQueryInvalidation(queryKeys.social.all);
  peer.dispatchEvent(new MessageEvent('message', { data: { type: 'clear' } }));

  assert.equal(writePersistentCache('integrationStatuses', key, {}, before), false);
  assert.deepEqual(writes, []);
  assert.equal(getUiViewState('chat:query', ''), '');
  assert.equal(appQueryClient.getQueryData(queryKeys.account.session()), undefined);
  assert.deepEqual(posted, [{ type: 'invalidate', key: queryKeys.social.all }]);
  assert.equal(writePersistentCache('integrationStatuses', key, {}, getCacheSessionGeneration()), true);
});

test('persistent cache isolates scopes, expires diskTtl, blocks late writes, and preserves CRM data', (t) => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    get length() {
      return store.size;
    },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
  t.after(() => {
    resetPersistentCacheScopeForTests();
    globalThis.localStorage = prevStorage;
  });

  // Seed formal CRM data that must NEVER be deleted by clearSessionQueryCache
  globalThis.localStorage.setItem('fcj-crm:alice@example.com', JSON.stringify({ contacts: [{ id: 'c1' }] }));

  setActiveCacheScope({ serverOrigin: 'https://a.example', accountEmail: 'alice@example.com', dataSource: 'live' });
  const scopeA = formatCacheScopeKey({ serverOrigin: 'https://a.example', accountEmail: 'alice@example.com', dataSource: 'live' });
  const genA = getCacheSessionGeneration();
  const baseTime = 1_700_000_000_000;
  assert.equal(writePersistentCache('nylasAccounts', scopeA, [{ id: 'mb-1' }], genA, baseTime), true);

  // Valid read within diskTtlMs
  const hit = readPersistentCache('nylasAccounts', scopeA, Array.isArray, baseTime + 5_000);
  assert.deepEqual(hit?.data, [{ id: 'mb-1' }]);

  // Expired diskTtlMs is safely discarded
  const expired = readPersistentCache(
    'nylasAccounts',
    scopeA,
    Array.isArray,
    baseTime + PERSISTENT_CACHE_POLICIES.nylasAccounts.diskTtlMs + 1,
  );
  assert.equal(expired, undefined);

  // Old schemaVersion or corrupted JSON is discarded without crashing
  const rawKey = persistentCacheStorageKey('nylasAccounts', scopeA);
  globalThis.localStorage.setItem(rawKey, JSON.stringify({ v: 999, scope: scopeA, savedAt: baseTime, payload: [] }));
  assert.equal(readPersistentCache('nylasAccounts', scopeA, Array.isArray, baseTime), undefined);
  globalThis.localStorage.setItem(rawKey, '{broken-json');
  assert.equal(readPersistentCache('nylasAccounts', scopeA, Array.isArray, baseTime), undefined);

  // Switch to account B -> late write from account A generation must be rejected
  setActiveCacheScope({ serverOrigin: 'https://a.example', accountEmail: 'bob@example.com', dataSource: 'live' });
  assert.equal(writePersistentCache('nylasAccounts', scopeA, [{ id: 'leaked' }], genA, baseTime), false);
  assert.equal(readPersistentCache('nylasAccounts', scopeA, Array.isArray, baseTime), undefined);

  // clearSessionQueryCache wipes throwaway caches but preserves CRM local records
  clearSessionQueryCache(false, true);
  assert.ok(globalThis.localStorage.getItem('fcj-crm:alice@example.com'));
});
