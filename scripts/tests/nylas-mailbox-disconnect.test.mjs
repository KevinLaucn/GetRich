import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createPostgresNylasStore } from '../../app/backend/legacy-node/src/integrations/nylas/postgres-bindings.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

const settings = { apiKey: 'fixture-key', applicationId: 'fixture-app', region: 'eu' };
const app = (id = settings.applicationId) =>
  Response.json({ data: { application_id: id, region: 'eu' } });

test('grant revocation validates application, targets only grant DELETE, and accepts only confirmed absence', async () => {
  let result, appId = settings.applicationId;
  const calls = [];
  const client = createNylasClient(async (url, options) => {
    const { pathname, origin } = new URL(url);
    assert.equal(origin, 'https://api.eu.nylas.com');
    calls.push([pathname, options.method, options.body]);
    if (pathname === '/v3/applications') return app(appId);
    return result();
  });
  const revoke = () => client.revokeGrant(settings, 'fixture/%');
  result = () => Response.json({ request_id: 'request' });
  await revoke();
  assert.deepEqual(calls.splice(0), [
    ['/v3/applications', 'GET', undefined],
    ['/v3/grants/fixture%2F%25', 'DELETE', undefined],
  ]);
  result = () => Response.json({ error: { type: 'grant.not_found' } }, { status: 404 });
  await revoke();
  await assert.rejects(client.message(settings, 'fixture-grant', 'message-id'), { code: 'provider_auth' });
  result = () => Response.json({ error: { type: 'api.not_found_error' } }, { status: 404 });
  await assert.rejects(client.message(settings, 'fixture-grant', 'message-id'), { code: 'provider_not_found' });
  for (const [status, type, code] of [
    [404, 'application.not_found', 'provider_rejected'],
    [401, 'api.authentication_error', 'provider_auth'],
    [429, 'api.rate_limit_error', 'provider_limit'],
    [502, 'api.internal_error', 'provider_rejected'],
    [200, '', 'invalid_response'],
  ]) {
    result = () => Response.json({ error: { type } }, { status });
    await assert.rejects(revoke(), { code });
  }
  result = () => new Response('<html>proxy error</html>', { status: 404 });
  await assert.rejects(revoke(), { code: 'provider_rejected' });
  result = () => { throw new Error('offline'); };
  await assert.rejects(revoke(), { code: 'provider_unavailable' });
  calls.length = 0;
  appId = 'different-app';
  await assert.rejects(revoke(), { code: 'application_mismatch' });
  assert.deepEqual(calls, [['/v3/applications', 'GET', undefined]]);
});

test('mailbox disconnect HTTP route requires the opted-in same origin, opaque ID and matching typed email', async (t) => {
  const accounts = [
    { id: 'grant-a', email: 'one@example.test', provider: 'google' },
    { id: 'grant-b', email: 'two@example.test', provider: 'imap' },
  ];
  const calls = [];
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const options = {
    origin,
    acceptPeer: () => true,
    client: createNylasClient(async (url, request) => {
      if (new URL(url).pathname === '/v3/applications') return app();
      calls.push([new URL(url).pathname, request.method]);
      return Response.json({ request_id: 'fixture-request' });
    }),
    store: {
      read: async () => ({ ...settings, accounts }),
      disconnectAccount: async (id, email, revoke) => {
        assert.equal(id, accounts[0].id);
        assert.equal(email, accounts[0].email);
        await revoke();
        accounts.shift();
        return true;
      },
    },
  };
  const call = async (path, body, site = 'same-origin', caller = origin) => {
    const res = await fetch(origin + '/api/integrations/nylas/mail/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Sec-Fetch-Site': site,
        ...(body ? { Origin: caller, 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return [res.status, await res.json()];
  };
  handler = createNylasLocalHandler(options);
  const [, { accounts: [viewer] }] = await call('accounts');
  assert.equal(viewer.canDisconnect, undefined);
  assert.equal((await call('disconnect?account=' + viewer.id, { confirmEmail: viewer.email }))[0], 403);
  handler = createNylasLocalHandler({ ...options, writeEnabled: true });
  const [, { accounts: [one] }] = await call('accounts');
  assert.equal(one.canDisconnect, true);
  assert.notEqual(one.id, accounts[0].id);
  const path = 'disconnect?account=' + one.id;
  assert.equal((await call(path))[0], 405);
  assert.equal((await call(path, { confirmEmail: one.email }, 'cross-site'))[0], 403);
  assert.equal((await call(path, { confirmEmail: one.email }, 'same-origin', 'http://other.test'))[0], 403);
  assert.equal((await call(path, { confirmEmail: 'two@example.test' }))[0], 400);
  assert.equal((await call(path, { confirmEmail: one.email, grant: 'grant-b' }))[0], 400);
  assert.equal((await call('disconnect?account=' + '0'.repeat(64), { confirmEmail: one.email }))[0], 409);
  assert.equal(calls.length, 0);
  assert.deepEqual(await call(path, { confirmEmail: ' ONE@example.test ' }), [200, { disconnected: true }]);
  assert.deepEqual(calls, [['/v3/grants/grant-a', 'DELETE']]);
  assert.deepEqual((await call('accounts'))[1].accounts.map(({ email }) => email), ['two@example.test']);
});

test('Postgres disconnect rolls back a failed provider revoke and serializes the local tombstone after success', async () => {
  const events = [];
  let state;
  const connection = {
    async query(sql, args) {
      if (sql.includes('lock_local_nylas_disconnect')) {
        assert.deepEqual(args, ['fixture-app', 'eu', 'test-grant', 'one@example.test']);
        events.push('lock');
        return { rows: state === 'missing' ? [] : [{ disconnected: state === 'disconnected' }] };
      }
      if (sql.includes('finish_local_nylas_disconnect')) {
        events.push('finish');
        return { rows: [{ disconnected: true }] };
      }
      events.push(sql);
    },
    release: () => events.push('release'),
  };
  const store = createPostgresNylasStore({ connect: async () => connection }, settings);
  const disconnect = (revoke) => store.disconnectAccount('test-grant', 'one@example.test', revoke);
  await assert.rejects(disconnect(async () => { throw new Error('provider failed'); }), /provider failed/);
  assert.deepEqual(events.splice(0), ['BEGIN', 'lock', 'ROLLBACK', 'release']);
  state = 'missing';
  assert.equal(await disconnect(() => assert.fail('missing binding')), false);
  assert.deepEqual(events.splice(0), ['BEGIN', 'lock', 'ROLLBACK', 'release']);
  state = 'disconnected';
  assert.equal(await disconnect(() => assert.fail('must not repeat a confirmed revoke')), true);
  assert.deepEqual(events.splice(0), ['BEGIN', 'lock', 'COMMIT', 'release']);
  state = 'active';
  assert.equal(await disconnect(() => events.push('revoke')), true);
  assert.deepEqual(events, ['BEGIN', 'lock', 'revoke', 'finish', 'COMMIT', 'release']);
});
