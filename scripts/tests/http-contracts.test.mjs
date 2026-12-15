import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { routes } from '../../app/contracts/http/routes.mjs';
import { contractResponder } from '../../app/backend/legacy-node/src/core/http-contract.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';
import { requestApi } from '../../app/frontend/src/services/http-client.ts';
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

test('server never emits or logs an incompatible success body', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let result;
  const res = {
    writeHead(status, headers) {
      result = { status, headers };
      return this;
    },
    end(value) {
      result.value = JSON.parse(value);
    },
  };
  contractResponder(routes.accountSession, res)(200, {
    email: 'fixture@example.test',
    token: 'test-secret',
  });
  assert.equal(result.status, 500);
  assert.deepEqual(result.value, { error: 'invalid_response' });
  assert.doesNotMatch(
    JSON.stringify(log.mock.calls.map((call) => call.arguments)),
    /fixture@example.test|test-secret/,
  );
});

test('existing mailbox client reaches the real HTTP handler using the shared contract', async (t) => {
  let handler;
  let reads = 0;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  handler = createNylasLocalHandler({
    origin,
    acceptPeer: () => true,
    store: {
      async read() {
        reads++;
        return {
          name: 'Nylas',
          applicationId: 'test-app',
          region: 'us',
          accounts: [{ id: 'fixture-grant', email: 'mailbox@example.test', provider: 'google' }],
        };
      },
    },
  });
  const rawFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (request) => {
    const url = new URL(request.url);
    return rawFetch(new URL(url.pathname + url.search, origin), {
      method: request.method,
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
  });
  const {
    accounts: [account],
  } = await readNylasMailAccounts();
  assert.match(account.id, /^[a-f0-9]{64}$/);
  assert.equal(reads, 1);
  const url =
    origin + routes.mailUnreadCount.path + '?account=' + account.id + '&account=' + account.id;
  assert.equal((await rawFetch(url, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 400);
  assert.equal(reads, 1, 'the duplicate query must fail before accessing the mailbox');
  assert.equal(
    (await rawFetch(origin + '/api/integrations/nylas/new-without-contract')).status,
    404,
  );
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
