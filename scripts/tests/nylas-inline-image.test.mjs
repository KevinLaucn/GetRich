import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

test('CID reads only matching raster images in this grant and this message', async () => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');
  const settings = {
    applicationId: 'fixture', revision: 'v1', region: 'us',
    accounts: ['grant-a', 'grant-b'].map((id) => ({ id, email: id + '@example.test' })),
  };
  const file = { id: 'provider-file', content_id: '<logo@example.test>', content_type: 'image/png', size: bytes.length };
  const message = { id: 'provider-message', thread_id: 'provider-thread', attachments: [file] };
  let downloads = 0;
  const read = createNylasMailApi({
    now: Date.now,
    store: { read: async () => settings },
    client: {
      folders: async () => ({ data: [{ id: 'inbox', attributes: ['\\Inbox'] }] }),
      inboxThreads: async () => ({ data: [{ id: message.thread_id }] }),
      threadMessages: async () => ({ data: [message] }),
      message: async () => ({ data: message }),
      downloadAttachment: async (_settings, grant, id, fileId) => {
        assert.equal(grant, 'grant-a');
        assert.equal(id, message.id);
        assert.equal(fileId, file.id);
        downloads++;
        return bytes;
      },
    },
  });
  const call = (path, params) => read('/mail/' + path, new URLSearchParams(params));
  const { accounts: [a, b] } = await call('accounts');
  const { threads: [thread] } = await call('inbox', { account: a.id });
  const { messages: [row] } = await call('thread', { account: a.id, thread: thread.id });
  assert.deepEqual(row.inlineIds, ['logo@example.test']);
  const query = { account: a.id, thread: thread.id, message: row.id, cid: 'logo@example.test' };
  assert.deepEqual(await call('inline-image', query), {
    url: 'data:image/png;base64,' + bytes.toString('base64'),
  });
  await assert.rejects(call('inline-image', { ...query, account: b.id }), { code: 'mail_cursor_expired' });
  await assert.rejects(call('inline-image', { ...query, cid: 'unknown' }), { code: 'provider_not_found' });
  file.content_type = 'image/svg+xml';
  await assert.rejects(call('inline-image', query), { code: 'provider_not_found' });
  assert.equal(downloads, 1);
});
