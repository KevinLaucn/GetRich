import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

const settings = {
  region: 'eu', apiKey: 'fixture-key', applicationId: 'test-app',
  accounts: [{ id: 'private-grant', email: 'example@example.test', provider: 'google' }],
};
const destination = 'configured-Destination_42';
const payload = {
  id: destination,
  type: 'webhook',
  status: 'active',
  trigger_types: ['message.deleted', 'message.created', 'message.created', 'message.updated', 'grant.expired'],
  webhook_url: 'https://private.example.test/webhooks/nylas',
  webhook_secret: 'private-signature',
  notification_email_addresses: ['private@example.test'],
};

test('Nylas project destination is read by exact ID, with redacted output and normalized provider states', async () => {
  let providerState = 'active';
  let providerId = destination;
  let calls = 0;
  const client = createNylasClient(async (url, options) => {
    calls += 1;
    assert.equal(url, `https://api.eu.nylas.com/v3/webhooks/${destination}`);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    return Response.json({ data: { ...payload, id: providerId, status: providerState } });
  });
  for (const [input, state] of [
    ['active', 'active'], ['pause', 'inactive'], ['failing', 'failing'], ['failed', 'failed'],
    ['upstream-new-state', 'unknown'], ['__proto__', 'unknown'],
  ]) {
    providerState = input;
    assert.deepEqual(await client.webhookDestinationStatus(settings, destination), {
      state,
      messageEvents: ['message.created', 'message.updated', 'message.deleted'],
    });
  }
  await assert.rejects(client.webhookDestinationStatus(settings, '../bad'), { code: 'invalid_input' });
  assert.equal(calls, 6);
  providerId = 'different-project-destination';
  await assert.rejects(client.webhookDestinationStatus(settings, destination), { code: 'invalid_response' });
});

for (const id of ['', destination]) {
  test(`mailbox-scoped route with ${id ? 'explicit' : 'missing'} destination configuration`, async (t) => {
    let calls = 0;
    let providerError = false;
    const client = createNylasClient(async () => {
      calls += 1;
      if (providerError) return Response.json({ error: 'private upstream message' }, { status: 400 });
      return Response.json({ data: { ...payload, trigger_types: ['message.created', 'message.opened'] } });
    });
    const server = createServer().listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    server.on('request', createNylasLocalHandler({
      origin, store: { read: async () => settings }, client, webhookDestinationId: id,
    }));
    const base = origin + '/api/integrations/nylas/mail';
    const headers = { 'sec-fetch-site': 'same-origin' };
    const { accounts: [account] } = await (await fetch(`${base}/accounts`, { headers })).json();
    const route = `${base}/webhook-status`;
    const permitted = `${route}?account=${account.id}`;
    assert.equal((await fetch(permitted, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(`${route}?account=${'0'.repeat(64)}`, { headers })).status, 409);
    assert.equal((await fetch(`${permitted}&destination=${destination}`, { headers })).status, 400);
    assert.equal(calls, 0);
    assert.deepEqual(await (await fetch(permitted, { headers })).json(), id
      ? { state: 'active', messageEvents: ['message.created'] }
      : { state: 'not_configured', messageEvents: [] });
    assert.equal(calls, id ? 1 : 0);
    if (id) {
      providerError = true;
      assert.deepEqual(await (await fetch(permitted, { headers })).json(), { state: 'unavailable', messageEvents: [] });
      assert.equal(calls, 2);
    }
  });
}
