import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidNylasMailAccounts, requestApi } from '../../app/frontend/src/services/http-client.ts';
import { readNylasMailAccounts } from '../../app/frontend/src/services/integrations/nylas.ts';

test('client rejects an unregistered operation, malformed patch, and mis-shaped success', async (t) => {
  const fixture = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ unreadCount: '9' }),
  );
  await assert.rejects(requestApi('toString'), { code: 'invalid_request' });
  await assert.rejects(requestApi('preferencesUpdate', { payload: {} }), {
    code: 'invalid_request',
  });
  await assert.rejects(
    requestApi('preferencesUpdate', {
      payload: { browserNotificationsEnabled: 'false' },
    }),
    { code: 'invalid_request' },
  );
  assert.equal(fixture.mock.callCount(), 0);
  await assert.rejects(requestApi('mailUnreadCount', { query: { account: 'a'.repeat(64) } }), {
    code: 'invalid_response',
  });
  assert.equal(fixture.mock.callCount(), 1);
});

test('cached mailbox arrays must satisfy the mail accounts response contract', () => {
  const mailbox = { id: 'a'.repeat(64), provider: 'google', email: 'alice@example.com' };
  assert.equal(isValidNylasMailAccounts([]), true);
  assert.equal(isValidNylasMailAccounts([mailbox, { ...mailbox, aliases: null }]), true);
  for (const invalid of [null, {}, { ...mailbox, email: {} }, { ...mailbox, aliases: [1] }]) {
    assert.equal(isValidNylasMailAccounts([mailbox, invalid]), false);
  }
});

test('mail account consumers share one request and a single caller can abort safely', async () => {
  const { readNylasMailAccounts, invalidateMailAccountDirectory } =
    await import('../../app/frontend/src/services/integrations/nylas.ts');
  const fetchBefore = globalThis.fetch;
  const controller = new AbortController();
  let finish;
  let calls = 0;
  try {
    invalidateMailAccountDirectory();
    globalThis.fetch = async (request) => {
      assert.match(request.url, /\/mail\/accounts$/);
      calls++;
      if (calls === 1) await new Promise((resolve) => { finish = resolve; });
      return Response.json({ accounts: [] });
    };
    const cancelled = readNylasMailAccounts(controller.signal);
    const remaining = readNylasMailAccounts();
    controller.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    await new Promise(setImmediate);
    finish();
    assert.deepEqual(await remaining, { accounts: [] });
    assert.deepEqual(await readNylasMailAccounts(), { accounts: [] });
    assert.equal(calls, 1);
    invalidateMailAccountDirectory();
    assert.deepEqual(await readNylasMailAccounts(), { accounts: [] });
    assert.equal(calls, 2);
  } finally {
    invalidateMailAccountDirectory();
    globalThis.fetch = fetchBefore;
  }
});

test('JSON SDK dispatch preserves the account query, false PATCH and request controls', async (t) => {
  const controller = new AbortController();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    seen.push(request);
    if (request.method === 'PATCH') {
      assert.deepEqual(await request.json(), { browserNotificationsEnabled: false });
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    return Response.json({ unreadCount: 9 });
  });
  const account = 'a'.repeat(64);
  const unread = await requestApi('mailUnreadCount', { query: { account }, signal: controller.signal });
  assert.equal(unread.data.unreadCount, 9);
  const observed = new URL(seen[0].url);
  assert.equal(observed.pathname, '/api/integrations/nylas/mail/unread-count');
  assert.equal(observed.searchParams.get('account'), account);
  assert.equal(seen[0].cache, 'no-store');
  assert.equal(seen[0].credentials, 'same-origin');
  assert.equal(seen[0].redirect, 'error');
  controller.abort();
  assert.equal(seen[0].signal.aborted, true);
  const patch = await requestApi('preferencesUpdate', {
    payload: { browserNotificationsEnabled: false }, keepalive: true,
  });
  assert.equal(seen[1].keepalive, true);
  assert.equal(patch.response.status, 400);
  assert.deepEqual(patch.data, { error: 'invalid_request' });
});

test('mail settings accept the Rust response with or without the newer chat preference', async (t) => {
  const base = {
    mailRemoteImagesEnabled: false, mailRemoteImagesMode: 'manual',
    mailOpenTrackingEnabled: false, mailBlockTrackersEnabled: true,
    mailNotificationsEnabled: true, mailNotificationScope: 'all',
    mailNotificationPreview: true, mailNotificationSound: false,
    quietHoursEnabled: false, quietHoursStart: '22:00', quietHoursEnd: '08:00',
    browserNotificationsEnabled: false, mailDefaultSendAccount: 'primary',
    mailDefaultReplyMode: 'reply', mailUndoSendSeconds: 5, mailAutoArchiveOnSend: true,
    mailBlockedSenders: [],
  };
  const cases = [base, { ...base, chatNotificationsEnabled: false }];
  const mock = t.mock.method(globalThis, 'fetch', async (request) => {
    const value = cases[mock.mock.callCount() % cases.length];
    return Response.json(request.method === 'PATCH'
      ? { ...value, chatNotificationsEnabled: false, mailAutoArchiveOnSend: false }
      : value);
  });
  const results = [
    (await requestApi('preferencesRead')).data,
    (await requestApi('preferencesRead')).data,
  ];
  assert.ok(results.some((value) => value.chatNotificationsEnabled === false));
  assert.ok(results.some((value) => !('chatNotificationsEnabled' in value)));
  const saved = await requestApi('preferencesUpdate', { payload: { mailAutoArchiveOnSend: false } });
  assert.equal(saved.data.mailAutoArchiveOnSend, false);
  assert.equal(saved.data.chatNotificationsEnabled, false);
});
