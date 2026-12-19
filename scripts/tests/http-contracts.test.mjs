import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isValidNylasMailAccounts, requestApi } from '../../app/frontend/src/services/http-client.ts';
import { readNylasMailAccounts } from '../../app/frontend/src/services/integrations/nylas.ts';
import {
  readMailTranslation, readMailTranslationPreferences, runMailTranslation, saveMailTranslationPreferences,
} from '../../app/frontend/src/services/mail-translation.ts';

test('mail translation reads cached state without writing and queues only opaque message identity', async (t) => {
  const letter = { accountId: 'a'.repeat(64), threadId: 'b'.repeat(64), messageId: 'c'.repeat(64) };
  const calls = [];
  const initial = { enabled: false, mode: 'manual', provider: 'google', targetLanguage: 'zh-CN' };
  const opts = { ...initial, enabled: true, mode: 'automatic', provider: 'ai' };
  t.mock.method(globalThis, 'fetch', async (request) => {
    const url = new URL(request.url);
    calls.push({method: request.method, query: Object.fromEntries(url.searchParams), cache: request.cache,
      body: request.method === 'GET' ? undefined : await request.json()});
    if (url.pathname.endsWith('/preferences')) return Response.json(request.method === 'GET' ? initial : opts);
    return Response.json({status: request.method === 'GET' ? 'ready' : 'pending', translatedText: '保留的译文', errorCode: null});
  });
  assert.deepEqual(await readMailTranslationPreferences(), initial);
  assert.deepEqual(await saveMailTranslationPreferences(opts), opts);
  assert.equal((await readMailTranslation(letter)).status, 'ready');
  assert.deepEqual(await runMailTranslation({ ...letter, retry: true }), {
    status:'pending',translatedText:'保留的译文', errorCode:null,
  });
  assert.deepEqual(calls, [
    {method: 'GET', query: {}, cache: 'no-store', body: undefined},
    {method: 'PUT', query: {}, cache: 'no-store', body: opts},
    {method: 'GET', query: letter, cache: 'no-store', body: undefined},
    {method: 'POST', query: {}, cache: 'no-store', body: {...letter,retry:true}},
  ]);
});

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

test('mail settings accept every Rust preference field while allowing older responses', async (t) => {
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
  const complete = { ...base, chatNotificationsEnabled: false, taskNotificationsEnabled: false };
  const openapi = JSON.parse(readFileSync(new URL('../../app/contracts/openapi.json', import.meta.url)));
  assert.deepEqual(
    Object.keys(complete).sort(),
    Object.keys(openapi.components.schemas.MailPreferences.properties).sort(),
  );
  const cases = [base, complete];
  const mock = t.mock.method(globalThis, 'fetch', async (request) => {
    const value = cases[mock.mock.callCount() % cases.length];
    return Response.json(request.method === 'PATCH'
      ? { ...complete, mailAutoArchiveOnSend: false }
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
  const notifications = await requestApi('preferencesUpdate', { payload: { taskNotificationsEnabled: false } });
  assert.equal(notifications.data.taskNotificationsEnabled, false);
});
