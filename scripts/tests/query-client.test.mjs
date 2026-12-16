import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryObserver } from '@tanstack/react-query';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  cachePolicies,
  clearSessionQueryCache,
  disposeQuerySyncChannel,
  invalidateMailAfterSend,
  queryKeys,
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
