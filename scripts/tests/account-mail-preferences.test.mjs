import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createLocalAccountHandler } from '../../app/backend/legacy-node/src/modules/account/local-account.mjs';

test('only a verified local account can retrieve or change its email preferences', async (t) => {
  const email = 'fixture-account@example.test';
  const password = 'fixture-password-for-test';
  const salt = '0123456789abcdef0123456789abcdef';
  const verifier =
    salt +
    ':' +
    scryptSync(JSON.stringify([email, password]), salt, 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    }).toString('hex');
  const records = new Map();
  const defaults = {
    mailRemoteImagesEnabled: false, mailOpenTrackingEnabled: false, mailRemoteImagesMode: 'manual',
    mailBlockTrackersEnabled: true, mailNotificationsEnabled: true, mailNotificationScope: 'all',
    mailNotificationPreview: true, mailNotificationSound: false, quietHoursEnabled: false,
    quietHoursStart: '22:00', quietHoursEnd: '08:00', browserNotificationsEnabled: false,
    mailDefaultSendAccount: 'primary', mailDefaultReplyMode: 'reply', mailUndoSendSeconds: 5,
    mailAutoArchiveOnSend: false, mailBlockedSenders: [],
  };
  const store = {
    read: async (subject) => records.get(subject) ?? defaults,
    update: async (subject, patch) => {
      const value = { ...(records.get(subject) ?? defaults), ...patch };
      records.set(subject, value);
      return value;
    },
  };
  let now = 1000;
  const server = createServer((req, res) => {
    void handler(req, res, new URL(req.url, origin).pathname);
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const subscriptions = new Map();
  const deviceId = '9917e8fd-30df-4ee2-ac45-4831e54a00fc';
  const mailPush = {
    publicKey: 'fixture-public-key',
    status: async (subject, id) => subscriptions.get(id) === subject ? 'fixture-hash' : null,
    subscribe: async (subject, _id, data, zone) => {
      assert.equal(zone, 'Asia/Shanghai');
      assert.equal(data.endpoint, 'test-only');
      subscriptions.set(deviceId, subject);
      return deviceId;
    },
    unsubscribe: async (subject, id) => {
      if (subscriptions.get(id) === subject) subscriptions.delete(id);
    },
    test: async (subject, id, prefs) =>
      subscriptions.get(id) === subject && prefs.quietHoursEnabled ? 'quiet' : 'gone',
  };
  const handler = createLocalAccountHandler({ origins: [origin], verifier, store, mailPush, now: () => now });
  function call(path, { method = 'GET', body, headers = {} } = {}) {
    return fetch(origin + '/api/account/' + path, {
      method,
      headers: {
        origin,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  assert.equal((await call('mail-preferences?email=' + email)).status, 401);
  assert.equal((await call('mail-push')).status, 401);
  assert.equal(
    (
      await call('mail-preferences', {
        method: 'PATCH',
        body: { email, mailOpenTrackingEnabled: true },
      })
    ).status,
    401,
  );
  assert.equal(
    (await call('login', { method: 'POST', body: { email, password: 'wrong' } })).status,
    401,
  );
  const signIn = () => call('login', { method: 'POST', body: { email, password } });
  const login = await signIn();
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { email, isSuperAdmin: false });
  const cookieHeader = login.headers.get('set-cookie');
  assert.match(cookieHeader, /Path=\/api\/account;.*HttpOnly; Secure; SameSite=Strict/);
  const headers = { cookie: cookieHeader.split(';')[0] };
  assert.equal((await call('mail-preferences?email=someone-else%40example.test', { headers })).status, 400);
  const initial = await call('mail-preferences', { headers });
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await initial.json(), defaults);
  const patch = (body, overridden = {}) =>
    call('mail-preferences', {
      method: 'PATCH',
      headers: { ...headers, ...overridden },
      body,
    });
  assert.equal(
    (await patch({ mailOpenTrackingEnabled: true }, { origin: 'https://untrusted.test' })).status,
    403,
  );
  assert.equal(
    (await patch({ mailOpenTrackingEnabled: true }, { 'sec-fetch-site': 'same-site' })).status,
    403,
  );
  assert.equal(
    (await patch({ email: 'other@example.test', mailOpenTrackingEnabled: true })).status,
    400,
  );
  assert.equal((await patch({ mailOpenTrackingEnabled: 'true' })).status, 400);
  assert.equal((await patch({ mailOpenTrackingEnabled: true }, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal(
    (await patch({ mailOpenTrackingEnabled: false }, { 'Content-Type': 'application/json; charset=utf-8' })).status,
    200,
  );
  assert.equal((await patch({ mailRemoteImagesMode: 'invalid' })).status, 400);
  assert.equal((await patch({ mailRemoteImagesMode: 'never' })).status, 200);
  assert.equal((await patch({ mailRemoteImagesMode: 'always' })).status, 200);
  assert.equal((await patch({ mailBlockTrackersEnabled: false })).status, 200);
  assert.equal((await patch({ mailBlockTrackersEnabled: true })).status, 200);
  assert.equal((await patch({ quietHoursStart: '25:00' })).status, 400);
  assert.equal((await patch({ mailUndoSendSeconds: 30 })).status, 400);
  assert.equal((await patch({ mailDefaultReplyMode: 'forward' })).status, 400);
  assert.equal(
    (
      await patch({
        mailNotificationsEnabled: false,
        mailNotificationScope: 'primary-account',
        mailNotificationPreview: false,
        mailNotificationSound: true,
        quietHoursEnabled: true,
        quietHoursStart: '23:00',
        quietHoursEnd: '07:00',
        browserNotificationsEnabled: true,
        mailDefaultSendAccount: 'primary-account',
        mailDefaultReplyMode: 'replyAll',
        mailUndoSendSeconds: 10,
        mailAutoArchiveOnSend: false,
      })
    ).status,
    200,
  );
  assert.equal((await patch({ mailRemoteImagesEnabled: true })).status, 200);
  assert.deepEqual(await (await patch({ mailOpenTrackingEnabled: true })).json(), {
    mailRemoteImagesEnabled: true,
    mailRemoteImagesMode: 'always',
    mailOpenTrackingEnabled: true,
    mailBlockTrackersEnabled: true,
    mailNotificationsEnabled: false,
    mailNotificationScope: 'primary-account',
    mailNotificationPreview: false,
    mailNotificationSound: true,
    quietHoursEnabled: true,
    quietHoursStart: '23:00',
    quietHoursEnd: '07:00',
    browserNotificationsEnabled: true,
    mailDefaultSendAccount: 'primary-account',
    mailDefaultReplyMode: 'replyAll',
    mailUndoSendSeconds: 10,
    mailAutoArchiveOnSend: false,
    mailBlockedSenders: [],
  });
  assert.deepEqual([...records.keys()], ['local-preview:' + email]);
  const browser = { subscription: { endpoint: 'test-only', keys: { p256dh: 'fixture', auth: 'fixture' } }, timeZone: 'Asia/Shanghai' };
  assert.equal((await call('mail-push', { method:'POST', headers:{ ...headers, origin:'https://other.test' }, body:browser })).status, 403);
  const pushResponse = await call('mail-push', { method:'POST', headers, body:browser });
  assert.equal(pushResponse.status, 201);
  const deviceCookie = pushResponse.headers.get('set-cookie');
  assert.match(deviceCookie, /HttpOnly; Secure; SameSite=Strict/);
  const pushHeaders = { cookie: headers.cookie + '; ' + deviceCookie.split(';')[0] };
  assert.deepEqual(await (await call('mail-push', { headers:pushHeaders })).json(), {
    publicKey:'fixture-public-key', endpointHash:'fixture-hash',
  });
  assert.deepEqual(await (await call('mail-push/test', { method:'POST', headers:pushHeaders, body:{testId:deviceId} })).json(), { result:'quiet' });
  assert.equal((await call('logout', { method: 'POST', headers:pushHeaders })).status, 200);
  assert.equal(subscriptions.size, 0);
  assert.equal((await call('mail-preferences', { headers })).status, 401);

  const laterLogin = await signIn();
  const laterHeaders = { cookie: laterLogin.headers.get('set-cookie').split(';')[0] };
  assert.deepEqual(await (await call('mail-preferences', { headers: laterHeaders })).json(), {
    mailRemoteImagesEnabled: true,
    mailRemoteImagesMode: 'always',
    mailOpenTrackingEnabled: true,
    mailBlockTrackersEnabled: true,
    mailNotificationsEnabled: false,
    mailNotificationScope: 'primary-account',
    mailNotificationPreview: false,
    mailNotificationSound: true,
    quietHoursEnabled: true,
    quietHoursStart: '23:00',
    quietHoursEnd: '07:00',
    browserNotificationsEnabled: true,
    mailDefaultSendAccount: 'primary-account',
    mailDefaultReplyMode: 'replyAll',
    mailUndoSendSeconds: 10,
    mailAutoArchiveOnSend: false,
    mailBlockedSenders: [],
  });
  const blockedEntry = Array.from({ length: 500 }, (_, i) => ({
    email: `spam-${i}@example.test`, name: '中文测试'.repeat(32), blockedAt: '2026-12-14T00:00:00.000Z',
  }));
  assert.ok(Buffer.byteLength(JSON.stringify({ mailBlockedSenders: blockedEntry })) > 4096);
  assert.equal(
    (
      await call('mail-preferences', {
        method: 'PATCH',
        headers: laterHeaders,
        body: { mailBlockedSenders: [{ email: 'invalid-email' }] },
      })
    ).status,
    400,
  );
  const saved = await patch({ mailBlockedSenders: blockedEntry }, laterHeaders);
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).mailBlockedSenders, blockedEntry);
  assert.equal((await patch({ mailBlockedSenders: [...blockedEntry, blockedEntry[0]] }, laterHeaders)).status, 400);
  now += 8 * 60 * 60 * 1000;
  assert.equal((await call('mail-preferences', { headers: laterHeaders })).status, 401);
});
