import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';
import { createNylasClient, NylasError } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
const url = 'data:image/png;base64,' + png;
async function fixture(client) {
  const read = createNylasMailApi({ now: Date.now, client, store: { read: async () => ({
    applicationId: 'test', revision: 'one', accounts: [{ id: 'grant-a' }, { id: 'grant-b' }],
  }) } });
  const { accounts } = await read('/mail/accounts', new URLSearchParams());
  return (email, account = accounts[0].id) => read('/mail/contact-picture', new URLSearchParams({ email, account }));
}

test('photos use exact email matches, fall back to inbox, and cache within each account', async () => {
  const calls = [];
  const photo = await fixture({
    contacts: async (_settings, grant, email, source) => {
      calls.push([grant, source]);
      return { data: source === 'address_book'
        ? [{ id: 'wrong', emails: [{ email: 'prefix-' + email }] }]
        : [{ id: 'right', emails: [{ email: email.toUpperCase() }] }] };
    },
    contactPicture: async (_settings, _grant, id) => {
      assert.equal(id, 'right');
      return { data: { picture: png } };
    },
  });
  assert.deepEqual(await photo('sender@example.test'), { url });
  assert.deepEqual(await photo('sender@example.test'), { url });
  assert.equal(calls.length, 2);
  await assert.rejects(photo('sender@example.test', '0'.repeat(64)), { code: 'mail_cursor_expired' });
  await assert.rejects(photo('not-an-email'), { code: 'invalid_input' });
});

test('one missing source permission does not prevent reading the other source', async () => {
  const photo = await fixture({
    contacts: async (_settings, _grant, email, source) => {
      if (source === 'address_book') throw new NylasError('provider_auth');
      return { data: [{ id: 'contact', emails: [{ email }] }] };
    },
    contactPicture: async () => ({ data: { picture: url } }),
  });
  assert.deepEqual(await photo('sender@example.test'), { url });
});

test('no photo and unsafe photo data retain initials without fetching remote URLs', async () => {
  for (const picture of [undefined, 'data:image/svg+xml;base64,PHN2Zz4=', 'a'.repeat(524289)]) {
    const photo = await fixture({
      contacts: async (_settings, _grant, email) => ({ data: [{ id: 'contact', emails: [{ email }] }] }),
      contactPicture: async () => ({ data: { picture, picture_url: 'http://127.0.0.1/private' } }),
    });
    assert.deepEqual(await photo('sender@example.test'), { url: null });
  }
});

test('provider requests encode grant/contact IDs and request profile picture explicitly', async () => {
  const paths = [];
  const client = createNylasClient(async (url) => {
    paths.push(new URL(url));
    return Response.json({ data: [] });
  });
  const settings = { region: 'us', apiKey: 'fixture' };
  await client.contacts(settings, 'a/b', 'sender@example.test', 'inbox', 'next');
  await client.contactPicture(settings, 'a/b', 'people/123#photo');
  assert.equal(paths[0].pathname, '/v3/grants/a%2Fb/contacts');
  assert.equal(paths[0].searchParams.get('email'), 'sender@example.test');
  assert.equal(paths[0].searchParams.get('source'), 'inbox');
  assert.equal(paths[1].pathname, '/v3/grants/a%2Fb/contacts/people%2F123%23photo');
  assert.equal(paths[1].searchParams.get('profile_picture'), 'true');
});
