import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

test('authorized inbox projects metadata, scopes cursors by grant and keeps reads non-mutating', async () => {
  let now = 0;
  let rateLimited = false;
  let corrupt = false;
  let writes = 0;
  let configured = true;
  let secondInboxCount;
  let indexNotifications = false;
  const threadForGrant = new Map([
    ['hidden-grant-a', 'ad047648-059b-4c92-8c39-e15fa4cc564a'],
    ['hidden-grant-b', '5fa4860a-6bb2-4650-8714-e2edc942603f'],
  ]);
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
      assert.equal(url.searchParams.get('limit'), '15');
      assert.ok(url.searchParams.get('select').split(',').includes('unread_count'));
      return Response.json(
        url.searchParams.has('page_token')
          ? {
              data: [
                {
                  id: `opaque-inbox-${grant}`,
                  name: '收件夹',
                  attributes: ['\\Inbox'],
                  unread_count: grant === 'hidden-grant-a' ? 848 : secondInboxCount,
                },
              ],
            }
          : {
              data: [{ id: 'not-inbox', name: 'INBOX', attributes: [] }],
              next_cursor: 'private-folders-page',
            },
      );
    }
    if (resource === 'threads') {
      if (url.pathname.endsWith('/threads/same-thread-id')) {
        return Response.json({ data: { id: 'same-thread-id', subject: 'Fixture subject' } });
      }
      assert.equal(url.searchParams.get('in'), 'opaque-inbox-' + grant);
      assert.equal(url.searchParams.get('limit'), '15');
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
    if (resource === 'messages' && url.searchParams.get('limit') === '10') {
      assert.equal(url.searchParams.get('in'), 'opaque-inbox-' + grant);
      assert.doesNotMatch(url.searchParams.get('select'), /body/);
      return Response.json({ data: [{
        id: 'provider-notification-id',
        thread_id: 'same-thread-id',
        date: 1000,
        from: [{ name: 'Sender fixture', email: 'sender@example.test' }],
        subject: 'New reply in an existing thread',
        snippet: 'Preview fixture',
        body: 'NOTIFICATION_BODY_MUST_NOT_LEAK',
      }] });
    }
    if (resource === 'messages' && url.searchParams.get('select') === 'id') {
      assert.equal(url.searchParams.get('limit'), '200');
      assert.equal(url.searchParams.has('thread_id'), false);
      if (grant === 'hidden-grant-b') {
        return Response.json({
          data: [{ id: url.searchParams.has('page_token') ? 'b2' : 'b1' }],
          next_cursor: 'repeating-cursor',
        });
      }
      return Response.json(
        url.searchParams.has('page_token')
          ? { data: [{ id: 'duplicate' }, { id: 'tail' }] }
          : { data: [{ id: 'head' }, { id: 'duplicate' }], next_cursor: 'private-count-cursor' },
      );
    }
    assert.equal(resource, 'messages');
    assert.equal(url.searchParams.get('limit'), '15');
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
      indexThreads: async (grant, ids) => {
        if (!indexNotifications) return undefined;
        assert.deepEqual(ids, ['same-thread-id']);
        return new Map([['same-thread-id', threadForGrant.get(grant)]]);
      },
      resolveThread: async (id) => {
        const match = [...threadForGrant].find(([, local]) => local === id);
        return match ? { grant_ref: match[0], external_id: 'same-thread-id' } : null;
      },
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
    const providerRequestsBeforeCount = calls.length;
    const [badge, badgeAgain] = await Promise.all([
      get('/unread-count?account=' + a),
      get('/unread-count?account=' + a),
    ]);
    for (const response of [badge, badgeAgain]) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { unreadCount: 848 });
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    // Counting does not download threads, bodies or perform writes.
    assert.ok(
      calls.slice(providerRequestsBeforeCount).every((url) => url.pathname.endsWith('/folders')),
    );
    assert.deepEqual((await get('/unread-count?account=' + b)).body, { unreadCount: null });
    secondInboxCount = 0;
    assert.deepEqual((await get('/unread-count?account=' + b)).body, { unreadCount: 0 });
    assert.equal((await get('/unread-count?account=' + 'a'.repeat(64))).status, 409);
    assert.equal((await get('/unread-count?account=' + a + '&cursor=' + b)).status, 400);
    assert.equal((await get('/unread-count?account=' + a, { site: 'cross-site' })).status, 403);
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
    const requestsBeforeTotals = calls.length;
    for (const response of await Promise.all([
      get('/total-count?account=' + a),
      get('/total-count?account=' + a),
    ])) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { totalCount: 3 });
    }
    assert.equal(calls.length, requestsBeforeTotals + 2);
    assert.deepEqual((await get('/total-count?account=' + a)).body, {
      totalCount: 3,
    });
    assert.equal(calls.length, requestsBeforeTotals + 2);
    assert.deepEqual((await get('/total-count?account=' + b)).body, {
      totalCount: null,
    });
    assert.equal((await get('/total-count?account=' + a, { site: 'cross-site' })).status, 403);
    const previews = await get('/notification-preview?account=' + a);
    assert.equal(previews.status, 200);
    assert.equal(previews.headers['cache-control'], 'no-store');
    assert.deepEqual(previews.body.messages, [{
      id: previews.body.messages[0].id,
      timestamp: 1000,
      sender: 'Sender fixture',
      senderEmail: 'sender@example.test',
      subject: 'New reply in an existing thread',
      snippet: 'Preview fixture',
    }]);
    assert.match(previews.body.messages[0].id, /^[a-f0-9]{64}$/);
    assert.notEqual((await get('/notification-preview?account=' + b)).body.messages[0].id, previews.body.messages[0].id);
    assert.equal((await get('/notification-preview?account=' + '0'.repeat(64))).status, 409);
    assert.equal((await get('/notification-preview?account=' + a + '&cursor=' + a)).status, 400);
    assert.equal((await get(`/inbox?account=${a}&in=all`)).status, 400);
    now = 16 * 60_000;
    assert.equal((await get(`/inbox?account=${a}&cursor=${next}`)).status, 409);
    rateLimited = true;
    const blocked = await get('/inbox?account=' + a);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '3');
    assert.deepEqual(blocked.body, { error: 'provider_limit', retryAfter: 3 });
    rateLimited = false;
    indexNotifications = true;
    const notificationA = (await get('/notification-preview?account=' + a)).body.messages[0];
    const notificationB = (await get('/notification-preview?account=' + b)).body.messages[0];
    assert.notEqual(notificationA.threadId, notificationB.threadId);
    assert.doesNotMatch(JSON.stringify(notificationA), /same-thread-id|hidden-grant-a/);
    assert.equal((await get('/inbox?account=' + a)).body.threads[0].id, notificationA.threadId);
    assert.equal((await get('/thread-route?thread=' + notificationB.threadId)).body.account, b);
    indexNotifications = false;
    corrupt = true;
    assert.equal((await get('/inbox?account=' + a)).status, 502);
    assert.equal(writes, 0);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
