import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

test('mail operations require local opt-in, preserve grant scope and correctly distinguish reply from forward', async () => {
  const now = 1_800_000_000_000;
  const calls = [];
  const provider = createNylasClient(async (input, options) => {
    const url = new URL(input);
    const path = url.pathname;
    calls.push({
      path,
      method: options.method,
      key: options.headers['Idempotency-Key'],
      payload: options.body && JSON.parse(options.body),
    });
    if (path.endsWith('/folders'))
      return Response.json({ data: [{ id: 'internal-inbox', attributes: ['\\Inbox'] }] });
    if (path.endsWith('/threads')) return Response.json({ data: [{ id: 'internal-thread' }] });
    if (path.endsWith('/threads/internal-thread'))
      return Response.json({ data: { unread: false } });
    if (path.endsWith('/messages'))
      return Response.json({
        data: [{ id: 'internal-mail', thread_id: 'internal-thread', snippet: 'preview' }],
      });
    if (path.endsWith('/messages/internal-mail')) {
      assert.equal(url.searchParams.get('fields'), 'include_basic_headers');
      return Response.json({
        data: {
          id: 'internal-mail',
          thread_id: 'internal-thread',
          body: '<p>Original</p>',
          headers: [{ name: 'Message-ID', value: '<fixture@example.test>' }],
          attachments: [
            {
              id: 'internal-file',
              filename: 'proof.pdf',
              content_type: 'application/pdf',
              size: 3,
            },
          ],
        },
      });
    }
    if (path.endsWith('/attachments/internal-file/download')) {
      assert.equal(url.searchParams.get('message_id'), 'internal-mail');
      return new Response(new Uint8Array([1, 2, 3]));
    }
    if (path.endsWith('/messages/send')) return Response.json({ data: { id: 'outbound-id' } });
    assert.fail('Unexpected provider call: ' + path);
  });
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'http://localhost:' + port;
  const fixtures = ['google', 'imap'].map((item) => ({
    provider: item,
    id: item + '-grant',
    email: item + '@example.test',
    senderName: '',
    replyTo: '',
    aliases: [],
  }));
  const options = {
    origin,
    client: provider,
    now: () => now,
    store: {
      read: async () => ({
        applicationId: 'fixture-app',
        region: 'us',
        apiKey: 'fixture-key',
        revision: 'revision',
        accounts: fixtures,
      }),
      setSenderName: async (grant, senderName) => {
        const account = fixtures.find((item) => item.id === grant);
        if (!account) return null;
        account.senderName = senderName;
        return senderName;
      },
      setMailboxSenderDefaults: async (grant, defaults) => {
        const account = fixtures.find((item) => item.id === grant);
        if (!account) return null;
        Object.assign(account, defaults);
        return defaults;
      },
    },
  };
  const call = (path, { payload, site = 'same-origin', from = origin } = {}) =>
    new Promise((resolve, reject) => {
      const content = payload && JSON.stringify(payload);
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/integrations/nylas/mail' + path,
          method: content ? 'POST' : 'GET',
          headers: {
            Host: 'localhost:' + port,
            'Sec-Fetch-Site': site,
            ...(content
              ? {
                  Origin: from,
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(content),
                }
              : {}),
          },
        },
        async (res) => {
          const parts = [];
          for await (const data of res) parts.push(data);
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(parts)) });
        },
      );
      req.on('error', reject);
      req.end(content);
    });
  try {
    handler = createNylasLocalHandler(options);
    assert.equal((await call('/send', { payload: {} })).data.error, 'mail_write_disabled');
    assert.equal(calls.length, 0);
    handler = createNylasLocalHandler({ ...options, writeEnabled: true });
    const {
      data: {
        accounts: [google, imap],
      },
    } = await call('/accounts');
    assert.equal(google.canWrite, true);
    assert.equal(google.canSetSenderName, true);
    assert.equal(google.canSetSenderDefaults, true);
    const googleAccount = 'account=' + google.id;
    assert.equal(
      (await call('/sender-name?' + googleAccount, { payload: { name: 'Bad\nName' } })).status,
      400,
    );
    assert.equal(
      (await call('/sender-defaults?' + googleAccount, { payload: { replyTo: 'not-an-email' } }))
        .status,
      400,
    );
    assert.deepEqual(
      (await call('/sender-name?' + googleAccount, { payload: { name: '  搞钱办测试  ' } })).data,
      { senderName: '搞钱办测试' },
    );
    assert.equal(
      (
        await call('/sender-defaults?' + googleAccount, {
          payload: {
            replyTo: '  reply-desk@example.test  ',
            defaultNewSignature: true,
            defaultReplySignature: false,
          },
        })
      ).data.replyTo,
      'reply-desk@example.test',
    );
    const saved = (await call('/accounts')).data.accounts;
    assert.equal(saved[0].senderName, '搞钱办测试');
    assert.equal(saved[0].replyTo, 'reply-desk@example.test');
    assert.equal(saved[1].senderName, '');
    assert.equal(saved[1].replyTo, '');

    const tokens = async (account) => {
      const q = 'account=' + account.id;
      const list = (await call('/inbox?' + q)).data;
      const thread = list.threads[0].id;
      const messages = (await call('/thread?' + q + '&thread=' + thread)).data.messages;
      assert.equal(messages[0].bodyMissing, true);
      return { q, thread, message: messages[0].id };
    };
    const g = await tokens(google);
    const i = await tokens(imap);
    const read = await call('/message?' + g.q + '&thread=' + g.thread + '&message=' + g.message);
    assert.equal(read.data.message.body, '<p>Original</p>');
    assert.equal(JSON.stringify(read.data).includes('internal-file'), false);
    const unread = { thread: g.thread, unread: false };
    assert.equal(
      (await call('/unread?' + g.q, { payload: unread, site: 'cross-site' })).status,
      403,
    );
    assert.equal(
      (await call('/unread?' + g.q, { payload: unread, from: 'http://localhost:9000' })).status,
      403,
    );
    assert.equal(
      (await call('/unread?' + i.q, { payload: unread })).data.error,
      'mail_cursor_expired',
    );
    assert.deepEqual((await call('/unread?' + g.q, { payload: unread })).data, { unread: false });
    assert.deepEqual(calls.at(-1), {
      path: '/v3/grants/google-grant/threads/internal-thread',
      method: 'PUT',
      key: undefined,
      payload: { unread: false },
    });
    const requestKey = now + '.ad4190bd-efc2-44d9-9ab1-728715ec30bc';
    const draft = {
      kind: 'reply',
      thread: g.thread,
      message: g.message,
      requestKey,
      subject: 'Re: example',
      body: '<p>Hello</p>',
      to: [{ email: 'example@example.test' }],
    };
    assert.equal(
      (await call('/send?' + i.q, { payload: draft })).data.error,
      'mail_cursor_expired',
    );
    assert.equal((await call('/send?' + g.q, { payload: { ...draft, to: [] } })).status, 400);
    for (const [target, replyId] of [
      [g, 'internal-mail'],
      [i, '<fixture@example.test>'],
    ]) {
      const response = await call('/send?' + target.q, {
        payload: { ...draft, ...{ thread: target.thread, message: target.message } },
      });
      assert.deepEqual(response.data, { sent: true });
      assert.equal(calls.at(-1).payload.reply_to_message_id, replyId);
      if (target === g) {
        assert.deepEqual(calls.at(-1).payload.from, [
          { email: 'google@example.test', name: '搞钱办测试' },
        ]);
        assert.deepEqual(calls.at(-1).payload.reply_to, [
          { email: 'reply-desk@example.test', name: '搞钱办测试' },
        ]);
      } else {
        assert.equal(calls.at(-1).payload.from, undefined);
        assert.equal(calls.at(-1).payload.reply_to, undefined);
      }

      assert.equal(calls.at(-1).key, requestKey);
    }
    assert.equal(
      (
        await call('/send?' + g.q, {
          payload: {
            ...draft,
            requestKey: requestKey.replace(String(now), String(now - 3_400_000)),
          },
        })
      ).data.error,
      'mail_send_expired',
    );
    const forwardKey = now + '.0d4190bd-efc2-44d9-9ab1-728715ec30bc';
    const forward = await call('/send?' + g.q, {
      payload: {
        ...draft,
        requestKey: forwardKey,
        kind: 'forward',
        subject: 'Fwd: example',
        body: '<blockquote>Original</blockquote>',
      },
    });
    assert.deepEqual(forward.data, { sent: true });
    assert.equal(calls.at(-1).payload.reply_to_message_id, undefined);
    assert.equal(calls.at(-1).payload.body, '<blockquote>Original</blockquote>');

    assert.deepEqual(calls.at(-1).payload.attachments, [
      { filename: 'proof.pdf', content_type: 'application/pdf', content: 'AQID' },
    ]);
    assert.equal(
      (await call('/sender-defaults?' + googleAccount, { payload: { replyTo: '' } })).data.replyTo,
      '',
    );
    assert.deepEqual(
      (
        await call('/send?' + googleAccount, {
          payload: {
            kind: 'new',
            requestKey: now + '.e13e4d62-90df-41fd-84f6-ff55c80f6dcf',
            subject: 'Fixture',
            body: '<p>Test</p>',
            to: [{ email: 'customer@example.test' }],
          },
        })
      ).data,
      { sent: true },
    );
    assert.equal(calls.at(-1).payload.reply_to, undefined);
    assert.equal(calls.at(-1).payload.reply_to_message_id, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
