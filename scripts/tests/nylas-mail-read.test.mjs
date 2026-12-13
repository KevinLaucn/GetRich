import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createNylasClient } from '../../backend/src/integrations/nylas/client.mjs';
import { createNylasLocalHandler } from '../../backend/src/modules/integrations/nylas-local.mjs';

test('authorized inbox projects metadata, scopes cursors by grant and keeps reads non-mutating', async () => {
  let now = 0;
  let rateLimited = false;
  let corrupt = false;
  let writes = 0;
  let configured = true;
  const calls = [];
  const client = createNylasClient(async (input, options) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(url.origin, 'https://api.us.nylas.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    const [, , , grant, resource] = url.pathname.split('/');
    assert.ok(['hidden-grant-a', 'hidden-grant-b'].includes(grant));
    if (resource === 'folders') {
      return Response.json(
        url.searchParams.has('page_token')
          ? { data: [{ id: `opaque-inbox-${grant}`, name: '收件夹', attributes: ['\\Inbox'] }] }
          : {
              data: [{ id: 'not-inbox', name: 'INBOX', attributes: [] }],
              next_cursor: 'private-folders-page',
            },
      );
    }
    if (resource === 'threads') {
      assert.equal(url.searchParams.get('in'), 'opaque-inbox-' + grant);
      assert.equal(url.searchParams.get('limit'), '20');
      assert.doesNotMatch(url.searchParams.get('select'), /body|latest_draft_or_message/);
      if (rateLimited)
        return Response.json(
          { message: 'SECRET API ERROR' },
          { status: 429, headers: { 'Retry-After': '3' } },
        );
      if (corrupt) return Response.json({ data: null });
      if (url.searchParams.has('page_token'))
        assert.equal(url.searchParams.get('page_token'), 'private-next/page');
      const thread = {
        id: 'same-thread-id',
        subject: 'Fixture subject',
        unread: true,
        starred: true,
        participants: [{ name: 'Fixture participant', email: 'participant@example.test' }],
        latest_message_received_date: 3123,
        message_ids: ['same-message-id'],
        latest_draft_or_message: { body: 'PRIVATE_UNPROJECTED_BODY' },
        grant_id: grant,
      };
      return Response.json({
        data: [thread],
        next_cursor: url.searchParams.has('page_token') ? null : 'private-next/page',
      });
    }
    assert.equal(resource, 'messages');
    assert.equal(url.searchParams.get('thread_id'), 'same-thread-id');
    return Response.json({
      data: [
        {
          id: 'same-message-id',
          thread_id: 'same-thread-id',
          from: [],
          body: 'DETAIL_BODY',
          attachments: [{ filename: 'proof.pdf' }, { filename: 'inline.jpg', is_inline: true }],
        },
        { id: 'wrong-row', thread_id: 'not-our-thread', body: 'WRONG_MESSAGE' },
      ],
    });
  });
  const settings = {
    apiKey: 'fixture-key',
    region: 'us',
    applicationId: 'fixture-app',
    revision: 'rev1',
    accounts: [
      { id: 'hidden-grant-a', email: 'a@example.test', provider: 'google' },
      { id: 'hidden-grant-b', email: 'b@example.test', provider: 'google' },
    ],
  };
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  handler = createNylasLocalHandler({
    origin: 'http://localhost:' + port,
    now: () => now,
    client,
    store: {
      read: async () => (configured ? settings : null),
      write: async () => {
        writes++;
      },
    },
  });
  const get = (endpoint, { site = 'same-origin', host = 'localhost', method = 'GET' } = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: '/api/integrations/nylas/mail' + endpoint,
          headers: { Host: host + ':' + port, 'Sec-Fetch-Site': site },
        },
        async (res) => {
          let body = '';
          for await (const piece of res) body += piece;
          resolve({ body: JSON.parse(body), status: res.statusCode, headers: res.headers });
        },
      );
      req.on('error', reject);
      req.end();
    });
  try {
    assert.equal((await get('/accounts', { site: 'cross-site' })).status, 403);
    assert.equal((await get('/accounts', { host: '127.0.0.1' })).status, 403);
    assert.equal((await get('/accounts', { method: 'POST' })).status, 405);
    configured = false;
    assert.deepEqual((await get('/accounts')).body, { accounts: [] });
    configured = true;
    const accounts = (await get('/accounts')).body.accounts;
    const [a, b] = accounts.map(({ id }) => id);
    assert.equal(calls.length, 0);
    assert.notEqual(a, b);
    const mail = await get('/inbox?account=' + a);
    assert.equal(mail.status, 200);
    assert.equal(mail.headers['cache-control'], 'no-store');
    assert.equal(calls.length, 3);
    assert.ok(
      !JSON.stringify(mail.body).match(
        /PRIVATE_UNPROJECTED_BODY|hidden-grant|private-next|same-thread-id/,
      ),
    );
    const [thread] = mail.body.threads;
    const next = mail.body.nextCursor;
    const unread = await get(`/inbox?account=${a}&view=unread`);
    assert.equal(unread.status, 200);
    assert.equal(calls.at(-1).searchParams.get('unread'), 'true');
    assert.equal((await get(`/inbox?account=${a}&view=unread&cursor=${next}`)).status, 409);
    assert.equal(
      (await get(`/inbox?account=${a}&view=archive`)).body.error,
      'mail_folder_unavailable',
    );
    assert.equal(thread.subject, 'Fixture subject');
    assert.equal(thread.count, 1);
    assert.equal((await get(`/inbox?account=${b}&cursor=${next}`)).status, 409);
    assert.equal((await get(`/thread?account=${b}&thread=${thread.id}`)).status, 409);
    const duplicate = await get(`/inbox?account=${a}&cursor=${next}`);
    assert.equal(duplicate.body.threads[0].id, thread.id);
    const other = await get('/inbox?account=' + b);
    assert.notEqual(other.body.threads[0].id, thread.id);
    assert.equal(calls.filter((url) => url.pathname.endsWith('/messages')).length, 0);
    const detail = await get(`/thread?account=${a}&thread=${thread.id}`);
    assert.deepEqual(
      detail.body.messages.map(({ body, files }) => [body, files]),
      [['DETAIL_BODY', ['proof.pdf']]],
    );
    assert.equal((await get(`/inbox?account=${a}&in=all`)).status, 400);
    now = 16 * 60_000;
    assert.equal((await get(`/inbox?account=${a}&cursor=${next}`)).status, 409);
    rateLimited = true;
    const blocked = await get('/inbox?account=' + a);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '3');
    assert.deepEqual(blocked.body, { error: 'provider_limit', retryAfter: 3 });
    rateLimited = false;
    corrupt = true;
    assert.equal((await get('/inbox?account=' + a)).status, 502);
    assert.equal(writes, 0);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
