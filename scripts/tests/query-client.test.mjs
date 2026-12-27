import assert from 'node:assert/strict';
import test from 'node:test';
import { readMailSentReceipts, recordMailSentReceipt, removeMailSentReceipts } from '../../app/frontend/src/lib/mail-receipt-journal.ts';
import { InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import {
  PERSISTENT_CACHE_POLICIES,
  appQueryClient,
  broadcastQueryInvalidation,
  cachePolicies,
  clearSessionQueryCache,
  disposeQuerySyncChannel,
  formatCacheScopeKey,
  getCacheSessionGeneration,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  getUiViewState,
  invalidateMailAfterSend,
  persistentCacheStorageKey,
  projectPersistentIdbPayload,
  queryKeys,
  readPersistentCache,
  resetPersistentCacheScopeForTests,
  setActiveCacheScope,
  setUiViewState,
  syncMailThreadUnreadCache,
  showPagedMailSnapshot,
  trimPersistentIdbPolicy,
  validatePersistentIdbPayload,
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
  assert.notDeepEqual(queryKeys.mail.contactPicture('acc-1','alice@example.com','scope-a'), queryKeys.mail.contactPicture('acc-1','alice@example.com','scope-b'));
  assert.notDeepEqual(queryKeys.mail.contactPicture('acc-1','alice@example.com','scope-a'), queryKeys.mail.contactPicture('acc-2','alice@example.com','scope-a'));
});

test('compose originals are memory-only and share the reader invalidation boundary', async (t) => {
  const mail = queryKeys.mail;
  const reader = mail.messageBody('scope-a', 'a', 't1', 'm1', 'rev');
  const compose = mail.messageBody('scope-a', 'a', 't1', 'm1', 'rev', 'compose');
  const unrelated = [
    mail.messageBody('scope-b', 'b', 't1', 'm1', 'rev', 'compose'),
    mail.messageBody('scope-a', 'a', 't2', 'm1', 'rev', 'compose'),
  ];
  assert.notDeepEqual(reader, compose, 'a reader snapshot cannot authorize composing');
  assert.notDeepEqual(compose, mail.messageBody('scope-b', 'a', 't1', 'm1', 'rev', 'compose'));
  assert.notDeepEqual(compose, mail.messageBody('scope-a', 'a', 't1', 'm2', 'rev', 'compose'));
  assert.notDeepEqual(compose, mail.messageBody('scope-a', 'a', 't1', 'm1', 'new-rev', 'compose'));
  assert.equal('mailBodies' in PERSISTENT_CACHE_POLICIES, false);
  assert.equal('mailComposeOriginals' in PERSISTENT_CACHE_POLICIES, false);
  t.after(() => appQueryClient.clear());
  for (const key of [reader, compose, ...unrelated]) appQueryClient.setQueryData(key, {});
  await appQueryClient.invalidateQueries({ queryKey: mail.thread('a', 't1'), refetchType: 'none' });
  assert.equal(appQueryClient.getQueryState(reader).isInvalidated, true);
  assert.equal(appQueryClient.getQueryState(compose).isInvalidated, true);
  for (const key of unrelated) assert.equal(appQueryClient.getQueryState(key).isInvalidated, false);
  clearSessionQueryCache(false, false);
  assert.equal(appQueryClient.getQueryData(compose), undefined);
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

test('peer legacy chat invalidation translates the same workspace generation only', async (t) => {
  const original = globalThis.BroadcastChannel;
  const peer = new EventTarget();
  disposeQuerySyncChannel();
  globalThis.BroadcastChannel = class {
    addEventListener = peer.addEventListener.bind(peer);
    postMessage() {}
    close() {}
  };
  t.after(() => {
    disposeQuerySyncChannel();
    globalThis.BroadcastChannel = original;
    resetPersistentCacheScopeForTests();
    appQueryClient.clear();
  });
  setActiveCacheScope({ accountEmail: 'chat@example.com', dataSource: 'live' });
  const key = queryKeys.social.messages(getMemoryCacheScope(), 'account', 'thread');
  appQueryClient.setQueryData(key, { messages: ['fixture'] });
  broadcastQueryInvalidation(queryKeys.social.all);
  const remote = JSON.stringify([getActiveCacheScopeKey(), getCacheSessionGeneration() + 8]);
  peer.dispatchEvent(new MessageEvent('message', { data: { type: 'invalidate',
    key: queryKeys.social.messages(remote, 'account', 'thread') } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(appQueryClient.getQueryState(key)?.isInvalidated, true);
  appQueryClient.setQueryData(key, { messages: ['other-fixture'] });
  peer.dispatchEvent(new MessageEvent('message', { data: { type: 'invalidate',
    key: queryKeys.social.messages(JSON.stringify(['different-workspace', 2]), 'account', 'thread') } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(appQueryClient.getQueryState(key)?.isInvalidated, false);
});

test('peer OAuth picture refresh discards old avatar results without touching another mailbox or history', async (t) => {
  const original = globalThis.BroadcastChannel;
  const peer = new EventTarget();
  disposeQuerySyncChannel();
  globalThis.BroadcastChannel = class {
    addEventListener = peer.addEventListener.bind(peer);
    postMessage() {}
    close() {}
  };
  t.after(() => {
    disposeQuerySyncChannel();
    globalThis.BroadcastChannel = original;
    resetPersistentCacheScopeForTests();
    appQueryClient.clear();
  });
  setActiveCacheScope({ accountEmail: 'admin@example.com', dataSource: 'live' });
  const scope = getMemoryCacheScope();
  const own = queryKeys.mail.contactPicture('a', 'own@example.com', scope);
  const missing = queryKeys.mail.contactPicture('a', 'contact@example.com', scope);
  const other = queryKeys.mail.contactPicture('b', 'contact@example.com', scope);
  const history = queryKeys.mail.thread('a', 't');
  appQueryClient.setQueryData(own, 'old-photo');
  appQueryClient.setQueryData(missing, null);
  appQueryClient.setQueryData(other, 'other-photo');
  appQueryClient.setQueryData(history, 'history');
  let finish;
  const pending = appQueryClient.fetchQuery({queryKey: own, staleTime:0, queryFn:()=>new Promise(resolve=>{finish=resolve;})}).catch(()=>undefined);
  broadcastQueryInvalidation(queryKeys.mail.all);
  peer.dispatchEvent(new MessageEvent('message', { data: { type: 'invalidate', key: ['mail','a','contactPicture'] } }));
  await new Promise(resolve=>setTimeout(resolve,0));
  finish('late-photo');
  await pending;
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(appQueryClient.getQueryData(own), undefined);
  assert.equal(appQueryClient.getQueryData(missing), undefined);
  assert.equal(appQueryClient.getQueryData(other), 'other-photo');
  assert.equal(appQueryClient.getQueryData(history), 'history');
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
  assert.equal(writePersistentCache('mailAccounts', scopeA, [{ id: 'mb-1' }], genA, baseTime), true);

  // Valid read within diskTtlMs
  const hit = readPersistentCache('mailAccounts', scopeA, Array.isArray, baseTime + 5_000);
  assert.deepEqual(hit?.data, [{ id: 'mb-1' }]);

  // Expired diskTtlMs is safely discarded
  const expired = readPersistentCache(
    'mailAccounts',
    scopeA,
    Array.isArray,
    baseTime + PERSISTENT_CACHE_POLICIES.mailAccounts.diskTtlMs + 1,
  );
  assert.equal(expired, undefined);

  // Old schemaVersion or corrupted JSON is discarded without crashing
  const rawKey = persistentCacheStorageKey('mailAccounts', scopeA);
  globalThis.localStorage.setItem(rawKey, JSON.stringify({ v: 999, scope: scopeA, savedAt: baseTime, payload: [] }));
  assert.equal(readPersistentCache('mailAccounts', scopeA, Array.isArray, baseTime), undefined);
  globalThis.localStorage.setItem(rawKey, '{broken-json');
  assert.equal(readPersistentCache('mailAccounts', scopeA, Array.isArray, baseTime), undefined);

  // Switch to account B -> late write from account A generation must be rejected
  setActiveCacheScope({ serverOrigin: 'https://a.example', accountEmail: 'bob@example.com', dataSource: 'live' });
  assert.equal(writePersistentCache('mailAccounts', scopeA, [{ id: 'leaked' }], genA, baseTime), false);
  assert.equal(readPersistentCache('mailAccounts', scopeA, Array.isArray, baseTime), undefined);

  // clearSessionQueryCache wipes throwaway caches but preserves CRM local records
  clearSessionQueryCache(false, true);
  assert.ok(globalThis.localStorage.getItem('fcj-crm:alice@example.com'));
});

test('IDB mail cache policies exclude bodies, trim fields, validate on read, and isolate dataSource changes', () => {
  assert.equal('mailBodies' in PERSISTENT_CACHE_POLICIES, false);

  const rawList = {
    threads: [
      {
        id: 't1',
        subject: 'Hello',
        snippet: 'Summary',
        unread: true,
        starred: false,
        hasAttachments: false,
        participants: [],
        body: '<p>SHOULD_BE_STRIPPED</p>',
        html: '<div>SHOULD_BE_STRIPPED</div>',
        messages: [{ id: 'm1', body: 'SECRET' }],
      },
    ],
    nextCursor: 'c1',
    refreshing: false,
    source: 'archive',
    extraRawBlob: 'DROP_ME',
  };
  const projectedList = projectPersistentIdbPayload('mailLists', rawList);
  assert.equal(validatePersistentIdbPayload('mailLists', projectedList), true);
  assert.equal('extraRawBlob' in projectedList, false);
  assert.equal('body' in projectedList.threads[0], false);
  assert.equal('html' in projectedList.threads[0], false);
  assert.equal('messages' in projectedList.threads[0], false);

  // Untrimmed list snapshot fails validation
  assert.equal(validatePersistentIdbPayload('mailLists', rawList), false);

  const rawThread = {
    messages: [
      {
        id: 'm1',
        from: [{ email: 'a@example.com', name: 'A' }],
        to: [{ email: 'b@example.com', name: 'B' }],
        cc: [],
        replyTo: [],
        subject: 'Sub',
        snippet: 'Snip',
        body: '<html><body>SECRET BODY HTML</body></html>',
        bodyMissing: false,
        truncated: false,
        inlineIds: [],
        attachments: [],
        files: [],
      },
    ],
    nextCursor: null,
    refreshing: false,
    source: 'gmail',
  };
  const projectedThread = projectPersistentIdbPayload('mailThreads', rawThread);
  assert.equal(validatePersistentIdbPayload('mailThreads', projectedThread), true);
  assert.equal(projectedThread.messages[0].body, '');
  assert.equal(projectedThread.messages[0].bodyMissing, true);
  assert.equal(validatePersistentIdbPayload('mailThreads', rawThread), false);

  // Switching dataSource bumps generation and clears memory cache
  resetPersistentCacheScopeForTests();
  setActiveCacheScope({ serverOrigin: 'https://a.example', accountEmail: 'alice@example.com', dataSource: 'live' });
  const genLive = getCacheSessionGeneration();
  setActiveCacheScope({ serverOrigin: 'https://a.example', accountEmail: 'alice@example.com', dataSource: 'sample' });
  assert.ok(getCacheSessionGeneration() > genLive);
  resetPersistentCacheScopeForTests();
});

test('trimPersistentIdbPolicy uses range-indexed openKeyCursor with bounded batch without full-table scan', async () => {
  const prevKeyRange = globalThis.IDBKeyRange;
  globalThis.IDBKeyRange = {
    bound: (lower, upper) => ({ lower, upper }),
  };
  try {
    const records = new Map();
    for (let i = 0; i < 405; i++) {
      const key = `mailThreads:scopeA:t-${i}`;
      records.set(key, { key, policyId: 'mailThreads', scopeKey: 'scopeA', updatedAt: 1000 + i });
    }
    // Unrelated scope records that must never be touched
    records.set('mailThreads:scopeB:t-0', { key: 'mailThreads:scopeB:t-0', policyId: 'mailThreads', scopeKey: 'scopeB', updatedAt: 1 });

    let usedOpenCursor = false;
    let usedOpenKeyCursor = false;
    let boundRange = null;
    const deletedKeys = [];

    const mockDb = {
      transaction() {
        const store = {
          openCursor() {
            usedOpenCursor = true;
            throw new Error('openCursor must not be called for eviction');
          },
          delete(k) {
            deletedKeys.push(k);
            records.delete(k);
          },
          index(name) {
            assert.equal(name, 'policyScopeUpdatedAt');
            return {
              count(range) {
                boundRange = range;
                const [p, s] = range.lower;
                const matching = Array.from(records.values()).filter((r) => r.policyId === p && r.scopeKey === s);
                const req = { result: matching.length, onsuccess: null, onerror: null };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
              openKeyCursor(range) {
                usedOpenKeyCursor = true;
                const [p, s] = range.lower;
                const matching = Array.from(records.values())
                  .filter((r) => r.policyId === p && r.scopeKey === s)
                  .sort((a, b) => a.updatedAt - b.updatedAt);
                let idx = 0;
                const req = { result: null, onsuccess: null, onerror: null };
                const step = () => {
                  if (idx >= matching.length) {
                    req.result = null;
                    req.onsuccess?.();
                    return;
                  }
                  req.result = {
                    primaryKey: matching[idx].key,
                    continue() {
                      idx += 1;
                      queueMicrotask(step);
                    },
                  };
                  req.onsuccess?.();
                };
                queueMicrotask(step);
                return req;
              },
            };
          },
        };
        return { objectStore: () => store };
      },
    };

    const deleted = await trimPersistentIdbPolicy(mockDb, 'mailThreads', 'scopeA', 200, 64);
    assert.equal(usedOpenCursor, false);
    assert.equal(usedOpenKeyCursor, true);
    assert.deepEqual(boundRange.lower, ['mailThreads', 'scopeA', -Infinity]);
    assert.equal(deleted, 64);
    assert.equal(deletedKeys[0], 'mailThreads:scopeA:t-0');
    assert.ok(records.has('mailThreads:scopeB:t-0'));
  } finally {
    globalThis.IDBKeyRange = prevKeyRange;
  }
});

test('mail list and thread disk snapshots share the in-flight authoritative read', async (t) => {
  t.after(() => appQueryClient.clear());
  for (const queryKey of [queryKeys.mail.inbox('qa', 'inbox'), queryKeys.mail.thread('qa', 'thread')]) {
    let reads = 0;
    let aborts = 0;
    let release;
    const page = { items: ['server'] };
    const observer = new InfiniteQueryObserver(appQueryClient, {
      queryKey, initialPageParam: null, getNextPageParam: () => undefined, retry: false,
      queryFn: ({ signal }) => {
        reads += 1;
        signal.addEventListener('abort', () => { aborts += 1; });
        return new Promise((resolve) => { release = () => resolve(page); });
      },
    });
    const stop = observer.subscribe(() => {});
    try {
      assert.equal(reads, 1);
      assert.equal(showPagedMailSnapshot(queryKey, { items: ['disk'] }, 1), true);
      assert.deepEqual(appQueryClient.getQueryData(queryKey).pages, [{ items: ['disk'], isDiskSnapshot: true }]);
      assert.equal(reads, 1, 'hydration must not restart the GET');
      assert.equal(aborts, 0, 'the original request stays live');
      release();
      await observer.getCurrentQuery().promise;
      assert.deepEqual(appQueryClient.getQueryData(queryKey).pages, [page]);
      assert.equal(showPagedMailSnapshot(queryKey, { items: ['old'] }, 1), false);
    } finally {
      stop();
    }
  }
});

test('accepted receipt journal survives readback, omits payloads, and isolates servers and disconnects', (t) => {
  const store = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  t.after(() => { resetPersistentCacheScopeForTests(); globalThis.localStorage = previous; });
  const a = { serverOrigin: 'https://a.example', accountEmail: 'same@example.com', dataSource: 'live' };
  const b = { ...a, serverOrigin: 'https://b.example' };
  setActiveCacheScope(a);
  const generation = getCacheSessionGeneration();
  const receipt = { requestKey: 'req', accountId: 'mailbox-a', timestamp: Math.floor(Date.now()/1000),
    subject: 'accepted subject', recipient: 'receiver', jobId: 'job', threadId: 'thread',
    snippet: 'private content', body: 'private body', recoveryDraft: { raw: 'private draft' } };
  recordMailSentReceipt(receipt, formatCacheScopeKey(a), generation);
  assert.equal(readMailSentReceipts()[0].status, 'sent_syncing');
  assert.equal(readMailSentReceipts()[0].snippet, '');
  assert.ok([...store.values()].every((value) => !value.includes('private')));
  setActiveCacheScope(b);
  assert.deepEqual(readMailSentReceipts(), []);
  recordMailSentReceipt({ ...receipt, requestKey: 'late' }, formatCacheScopeKey(a), generation);
  setActiveCacheScope(a);
  assert.deepEqual(readMailSentReceipts().map(({requestKey}) => requestKey), ['req']);
  removeMailSentReceipts([], formatCacheScopeKey(a), 'mailbox-a');
  assert.deepEqual(readMailSentReceipts(), []);
});
