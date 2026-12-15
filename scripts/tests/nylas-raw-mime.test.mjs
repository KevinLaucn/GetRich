import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { decodeRawMime } from '../../app/backend/legacy-node/src/integrations/nylas/raw-mime.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';
import { routes } from '../../app/contracts/http/routes.mjs';

const single = Buffer.concat([
  Buffer.from(
    [
      'From: sender@example.test',
      'To: mailbox@example.test',
      'Date: Mon, 14 Dec 2026 02:00:00 GMT',
      'Message-ID: <actual-message-id@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=fixture',
      '',
      '--fixture',
      'Content-Type: text/plain',
      '',
      'original body',
      '--fixture',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="proof.bin"',
      'Content-Transfer-Encoding: binary',
      '',
    ].join('\r\n') + '\r\n',
  ),
  Buffer.from([0, 19, 128, 255]),
  Buffer.from('\r\n--fixture--\r\n'),
]);
const partial = Buffer.from('MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nMIME bytes\r\n');

test('raw MIME decoding preserves wire bytes and detects missing message headers', () => {
  assert.deepEqual(decodeRawMime(single.toString('base64url')), { bytes: single, kind: 'message' });
  assert.deepEqual(decodeRawMime(partial.toString('base64url')), { bytes: partial, kind: 'mime' });
  for (const invalid of [
    'bad+encoding',
    'A',
    '====',
    Buffer.from('no headers').toString('base64url'),
  ]) {
    assert.deepEqual(decodeRawMime(invalid), { error: 'invalid_response' });
  }
});

test('provider raw lookup requests one message and rejects a mismatched grant or ID', async () => {
  const settings = { region: 'us', apiKey: 'test-only' };
  const response = (overrides) => ({
    data: {
      grant_id: 'grant-a',
      object: 'message',
      id: 'message-a',
      raw_mime: single.toString('base64url'),
      ...overrides,
    },
  });
  const client = (body) =>
    createNylasClient(async (request, options) => {
      const url = new URL(request);
      assert.equal(url.host, 'api.us.nylas.com');
      assert.equal(url.pathname, '/v3/grants/grant-a/messages/message-a');
      assert.equal(url.searchParams.get('fields'), 'raw_mime');
      assert.equal(options.method, 'GET');
      return Response.json(body);
    });
  assert.deepEqual(await client(response()).rawMessage(settings, 'grant-a', 'message-a'), {
    bytes: single,
    kind: 'message',
  });
  await assert.rejects(
    client(response({ grant_id: 'other' })).rawMessage(settings, 'grant-a', 'message-a'),
    { code: 'invalid_response' },
  );
  await assert.rejects(
    client(response({ id: 'other' })).rawMessage(settings, 'grant-a', 'message-a'),
    { code: 'invalid_response' },
  );
  await assert.rejects(
    client(response({ raw_mime: '' })).rawMessage(settings, 'grant-a', 'message-a'),
    { code: 'raw_mime_unavailable' },
  );
});

test('raw route sends the exact selected message as attachment and scopes it to mailbox and thread', async (t) => {
  let handle;
  const server = createServer((req, res) => void handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const seen = [];
  handle = createNylasLocalHandler({
    origin,
    acceptPeer: () => true,
    store: {
      read: async () => ({
        applicationId: 'fixture',
        region: 'us',
        revision: 'v1',
        accounts: ['grant-a', 'grant-b'].map((id) => ({
          id,
          provider: 'google',
          email: 'fixture@example.test',
        })),
      }),
    },
    client: {
      inboxThreads: async () => ({ data: [{ id: 'thread-a' }, { id: 'other-thread' }] }),
      threadMessages: async () => ({
        data: [
          { id: 'message-a', thread_id: 'thread-a' },
          { id: 'message-b', thread_id: 'thread-a' },
        ],
      }),
      rawMessage: async (_settings, grant, message) => {
        seen.push([grant, message]);
        if (message === 'message-a') return { bytes: single, kind: 'message' };
        return { bytes: partial, kind: 'mime' };
      },
    },
  });
  const get = (id, query, headers = { 'Sec-Fetch-Site': 'same-origin' }) =>
    fetch(origin + routes[id].path + (query ? '?' + new URLSearchParams(query) : ''), { headers });
  const {
    accounts: [a, b],
  } = await (await get('mailAccounts')).json();
  const {
    threads: [thread, other],
  } = await (await get('mailInbox', { account: a.id, view: 'all' })).json();
  const { messages } = await (await get('mailThread', { account: a.id, thread: thread.id })).json();
  const query = { account: a.id, thread: thread.id, message: messages[0].id };
  assert.equal((await get('mailRawMessage', query, {})).status, 403);
  assert.equal((await get('mailRawMessage', { ...query, account: b.id })).status, 409);
  assert.equal((await get('mailRawMessage', { ...query, thread: other.id })).status, 409);
  assert.equal(seen.length, 0);
  const original = await get('mailRawMessage', query);
  assert.equal(original.status, 200);
  assert.match(original.headers.get('content-disposition'), /attachment;.*\.eml$/);
  assert.equal(original.headers.get('x-getrich-mail-source'), 'message');
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), single);
  const mimeOnly = await get('mailRawMessage', { ...query, message: messages[1].id });
  assert.match(mimeOnly.headers.get('content-disposition'), /attachment;.*\.mime$/);
  assert.equal(mimeOnly.headers.get('x-getrich-mail-source'), 'mime');
  assert.deepEqual(Buffer.from(await mimeOnly.arrayBuffer()), partial);
  assert.deepEqual(seen, [
    ['grant-a', 'message-a'],
    ['grant-a', 'message-b'],
  ]);
});
