import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  digestPixel,
  loadLocalTracking,
} from '../../app/backend/legacy-node/src/integrations/nylas/mail-tracking.mjs';
import { sendScopedMail } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-send.mjs';
import { createMailOpenPixel } from '../../app/backend/legacy-node/src/modules/integrations/mail-open-pixel.mjs';

test('tracked send adds a stable pixel, the public GET records only its digest, and untracked sends remain clean', async () => {
  const now = 1_800_000_000_000;
  const records = new Map();
  const settings = { applicationId: 'app', region: 'us' };
  const account = { id: 'grant' };
  const requestKey = now + '.ad4190bd-efc2-44d9-9ab1-728715ec30bc';
  const pool = {
    query: async (sql, args) => {
      if (sql.includes('prepare')) {
        const [, , , digest] = args;
        if (!records.has(digest)) records.set(digest, { sent: false, opened: false });
        return { rows: [{ ready: true }] };
      }
      if (sql.includes('confirm')) {
        records.get(args[3]).sent = true;
        return { rows: [] };
      }
      if (sql.includes('list')) {
        const record = [...records.values()].find((row) => row.sent);
        return { rows: record ? [{ ref: args[3][0], opened: record.opened }] : [] };
      }
      assert.fail(sql);
    },
  };
  const tracker = await loadLocalTracking(pool, {
    FACAI_MAIL_PIXEL_ORIGIN: 'https://pixel.example.net',
    FACAI_MASTER_KEY: 'test-only-signing-secret-not-used-outside-this-test',
  });
  const sent = [];
  const client = {
    sendMessage: async (_settings, _grant, payload, key) => {
      sent.push({ payload, key });
      return { data: { id: 'provider-message', thread_id: 'provider-thread' } };
    },
  };
  const fixture = { client, settings, account, tracking: tracker, now: () => now };
  const input = {
    kind: 'new',
    subject: 'Fixture',
    body: '<p>Hello</p>',
    to: [{ email: 'test@example.net' }],
    requestKey,
  };
  await sendScopedMail({ ...fixture, input });
  assert.equal(sent[0].payload.body, '<p>Hello</p>');
  await assert.rejects(
    sendScopedMail({ ...fixture, tracking: null, input: { ...input, tracking: true } }),
    { code: 'mail_tracking_unavailable' },
  );
  await sendScopedMail({ ...fixture, input: { ...input, tracking: true } });
  await sendScopedMail({ ...fixture, input: { ...input, tracking: true } });
  assert.deepEqual(sent[1], sent[2]);
  const url = new URL(sent[1].payload.body.match(/src="([^"]+)"/)[1]);
  const token = url.pathname.split('/').at(-1).split('.')[0];
  const digest = digestPixel(token);
  assert.equal(records.has(token), false);
  assert.equal(records.has(digest), true);
  assert.equal(
    (await tracker.list(settings, account, ['provider-message'], false)).get('provider-message'),
    'pending',
  );
  const receiver = createMailOpenPixel(async (key) => {
    assert.equal(key, digest);
    records.get(key).opened = true;
  });
  const server = createServer((req, res) => void receiver(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const local = 'http://127.0.0.1:' + server.address().port;
    assert.equal((await fetch(local + '/api/mail')).status, 404);
    assert.equal((await fetch(local + url.pathname, { method: 'HEAD' })).status, 200);
    assert.equal(records.get(digest).opened, false);
    const image = await fetch(local + url.pathname);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'no-store');
    await image.arrayBuffer();
    assert.equal(
      (await tracker.list(settings, account, ['provider-thread'], true)).get('provider-thread'),
      'opened',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
