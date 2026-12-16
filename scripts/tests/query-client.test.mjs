import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  cachePolicies,
  clearSessionQueryCache,
  disposeQuerySyncChannel,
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
