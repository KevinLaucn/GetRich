import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  createZernioClient,
} from '../../app/backend/legacy-node/src/integrations/zernio/client.mjs';
import { readZernioKey } from '../../app/backend/legacy-node/src/modules/integrations/zernio-status.mjs';
import { createLocalAccountHandler } from '../../app/backend/legacy-node/src/modules/account/local-account.mjs';
import { createZernioStatus } from '../../app/backend/legacy-node/src/modules/integrations/zernio-status.mjs';

test('an empty Docker secret falls back to the server environment', async () => {
  const blankSecret = new URL('../../app/backend/legacy-node/config/no-provider-secret', import.meta.url);
  assert.equal(await readZernioKey({ ZERNIO_API_KEY_FILE: blankSecret }), '');
  assert.equal(
    await readZernioKey({ ZERNIO_API_KEY_FILE: blankSecret, ZERNIO_API_KEY: ' fixture ' }),
    'fixture',
  );
});

test('v2 SDK follows account cursors and only returns aggregate status', async () => {
  let status = 200;
  const cursors = [];
  const client = createZernioClient({
    apiKey: 'test-fixture',
    fetchImpl: async (request) => {
      const url = new URL(request.url);
      assert.equal(url.origin + url.pathname, 'https://api.zernio.com/v2/accounts');
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.get('authorization'), 'Bearer test-fixture');
      assert.equal(request.redirect, 'error');
      assert.equal(url.searchParams.get('limit'), '100');
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      return Response.json(
        status !== 200
          ? { error: { message: 'private upstream error', retryable: true } }
          : cursor
            ? {
                data: [
                  { id: 'private A', status: 'connected' },
                  { id: 'private B', status: 'parked' },
                ],
                pagination: { hasMore: false, nextCursor: null },
              }
            : {
                data: [
                  { id: 'private A', status: 'connected' },
                  { id: 'private C', status: 'disconnected' },
                ],
                pagination: { hasMore: true, nextCursor: 'next' },
              },
        { status },
      );
    },
  });
  assert.deepEqual(await client.checkConnection(), {
    state: 'verified',
    accountCount: 3,
    connectedCount: 1,
    reconnectCount: 1,
    parkedCount: 1,
  });
  assert.deepEqual(cursors, [null, 'next']);
  for (const [http, state] of [
    [401, 'invalid_key'],
    [403, 'insufficient_access'],
    [402, 'billing_required'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
  ]) {
    status = http;
    assert.deepEqual(await client.checkConnection(), { state });
  }
});

test('unconfigured credential makes no outbound request; empty and malformed counts differ', async () => {
  const status = createZernioStatus({ readKey: async () => '', createClient: () => assert.fail() });
  assert.deepEqual(await status(), { state: 'not_configured' });
  let pagination = { hasMore: false, nextCursor: null };
  const client = createZernioClient({
    apiKey: 'fixture',
    fetchImpl: async () => Response.json({ data: [], pagination }),
  });
  assert.deepEqual(await client.checkConnection(), {
    state: 'verified',
    accountCount: 0,
    connectedCount: 0,
    reconnectCount: 0,
    parkedCount: 0,
  });
  pagination = { hasMore: true, nextCursor: 'repeated' };
  assert.deepEqual(await client.checkConnection(), { state: 'unavailable' });
});

test('draft helper cannot send publish or scheduling flags and requires an idempotency key', async () => {
  const id = '112233445566778899aabbcc';
  const idempotencyKey = randomUUID();
  let calls = 0;
  const client = createZernioClient({
    apiKey: 'fixture',
    fetchImpl: async (request) => {
      calls++;
      assert.equal(request.url, 'https://api.zernio.com/v2/posts');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('idempotency-key'), idempotencyKey);
      assert.deepEqual(await request.json(), {
        content: 'Example draft',
        isDraft: true,
        platforms: [{ platform: 'instagram', accountId: id }],
      });
      return Response.json({ id, status: 'draft' }, { status: 201 });
    },
  });
  await assert.rejects(client.createDraft({ content: 'Example draft' }), TypeError);
  assert.deepEqual(
    await client.createDraft({
      content: 'Example draft',
      idempotencyKey,
      publishNow: true,
      scheduledFor: '2099-01-01',
      platforms: [{ platform: 'instagram', accountId: id, unknown: true }],
    }),
    { state: 'draft', id },
  );
  assert.equal(calls, 1);
});

test('only a verified local administrator can trigger the read-only check', async (t) => {
  const email = 'admin@example.test';
  const password = 'test password';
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
  let handler;
  const server = createServer(
    (req, res) => void handler(req, res, new URL(req.url, origin).pathname),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const path = origin + '/api/account/integrations/zernio/status';
  let checks = 0;
  for (const [superAdminEmail, isAdmin] of [
    [undefined, false],
    ['someone-else@example.test', false],
    [' ADMIN@EXAMPLE.TEST ', true],
  ]) {
    handler = createLocalAccountHandler({
      origins: [origin],
      verifier,
      store: {},
      superAdminEmail,
      checkZernioStatus: async () => {
        checks++;
        return { state: 'not_configured' };
      },
    });
    const sessionPath = origin + '/api/account/session';
    assert.equal((await fetch(sessionPath)).status, 401);
    assert.equal((await fetch(path)).status, 401);
    const login = await fetch(origin + '/api/account/login', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { email, isSuperAdmin: isAdmin });
    const headers = { origin, cookie: login.headers.get('set-cookie').split(';')[0] };
    assert.deepEqual(await (await fetch(sessionPath, { headers })).json(), {
      email,
      isSuperAdmin: isAdmin,
    });
    assert.equal((await fetch(path, { method: 'POST', headers })).status, 405);
    assert.equal(
      (await fetch(path, { headers: { ...headers, origin: 'http://example.test' } })).status,
      403,
    );
    const status = await fetch(path, { headers });
    assert.equal(status.status, isAdmin ? 200 : 403);
    if (isAdmin) assert.deepEqual(await status.json(), { state: 'not_configured' });
  }
  assert.equal(checks, 1);
});
