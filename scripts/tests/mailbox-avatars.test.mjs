import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMailboxAvatars } from '../../app/backend/legacy-node/src/integrations/nylas/mailbox-avatars.mjs';
import { avatarDataUrl, fetchPublicImage, publicImageAddress } from '../../app/backend/legacy-node/src/integrations/nylas/avatar-images.mjs';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><path fill="red" d="M0 0H1000V1000H0z"/></svg>';

test('own Google photo uses the provider ID from the bound grant and checks its email', async () => {
  const paths = [];
  let email = 'me@example.test';
  const client = createNylasClient(async (url) => {
    paths.push(new URL(url));
    return Response.json(url.includes('/contacts/') ? { data: { picture: png.toString('base64') } }
      : { data: { provider: 'google', email, provider_user_id: '1234567890' } });
  });
  const settings = { region: 'us', apiKey: 'fixture' };
  const account = { id: 'bound-grant', email };
  const { data } = await client.ownContactPicture(settings, account);
  assert.equal(data.picture, png.toString('base64'));
  assert.equal(paths[1].pathname, '/v3/grants/bound-grant/contacts/1234567890');
  assert.equal(paths[1].searchParams.get('profile_picture'), 'true');
  email = 'another@example.test';
  assert.deepEqual(await client.ownContactPicture(settings, account), { data: null });
  assert.equal(paths.length, 3);
});

test('reader fetches and caches own photo without requiring a contact or OAuth picture claim', async () => {
  const settings = { applicationId: 'app', revision: 'one', accounts: [
    { id: 'grant-a', email: 'a@example.test', provider: 'google' },
    { id: 'grant-b', email: 'b@example.test', provider: 'google' },
  ] };
  const fetched = [];
  const read = createNylasMailApi({ now: Date.now, store: { read: async () => settings },
    client: { ownContactPicture: async (_settings, account) => {
      fetched.push(account.id);
      return { data: { picture: png.toString('base64'), picture_url: 'https://lh3.googleusercontent.com/a/photo' } };
    } },
  });
  const { accounts: [a, b] } = await read('/mail/accounts', new URLSearchParams());
  const call = (account) => read('/mail/contact-picture', new URLSearchParams({ account: account.id, email: account.email }));
  assert.equal((await call(a)).source, 'provider_profile');
  assert.equal((await call(a)).url, avatarDataUrl(png));
  await call(b);
  assert.deepEqual(fetched, ['grant-a', 'grant-b']);
});

test('brand lookup uses BIMI first, rasterizes SVG, caches it, and uses registrable domains', async () => {
  const names = [];
  const requests = [];
  const avatars = createMailboxAvatars({ directory: '/unused',
    txt: async (name) => {
      names.push(name);
      return name === 'default._bimi.store.example.co.uk'
        ? ['v=BIMI1; l=https://cdn.example.test/brand.svg; a=https://cdn.example.test/mark.pem'] : [];
    },
    fetchImage: async (url) => { requests.push(url); return Buffer.from(svg); },
  });
  const image = await avatars.brand('sender@store.example.co.uk');
  assert.ok(image.startsWith('data:image/png;base64,'));
  const bytes = Buffer.from(image.split(',')[1], 'base64');
  assert.equal(bytes.readUInt32BE(16), 96);
  assert.equal(bytes.readUInt32BE(20), 96);
  assert.equal(await avatars.brand('other@store.example.co.uk'), image);
  assert.deepEqual(requests, ['https://cdn.example.test/brand.svg']);
  assert.deepEqual(names, ['default._bimi.store.example.co.uk']);
  await avatars.brand('sender@unknown.example.co.uk');
  assert.ok(names.includes('default._bimi.example.co.uk'));
  assert.ok(!names.includes('default._bimi.co.uk'));
});

test('ambiguous BIMI, unsafe SVG, and unsupported images retain fallback', async () => {
  const avatars = createMailboxAvatars({ directory: '/unused',
    txt: async () => ['v=BIMI1; l=https://example.test/a.svg', 'v=BIMI1; l=https://example.test/b.svg'],
    fetchImage: async () => { assert.fail('ambiguous records must not fetch'); },
  });
  assert.equal(await avatars.brand('a@example.test'), null);
  for (const input of [svg.replace('<path', '<image href="file:///etc/passwd"/><path'),
    svg.replace('<path', '<script>alert(1)</script><path'), '<!DOCTYPE svg>' + svg, '<html/>'])
    assert.throws(() => avatarDataUrl(Buffer.from(input)));
});

test('avatar fetch rejects private networks, literal IPs, and unsafe protocols before connecting', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '198.18.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1'])
    assert.equal(publicImageAddress(ip), false, ip);
  assert.equal(publicImageAddress('8.8.8.8'), true);
  assert.equal(publicImageAddress('2001:4860:4860::8888'), true);
  for (const url of ['http://example.test/x', 'https://127.0.0.1/x', 'https://example.test:8443/x', 'https://user:pass@example.test/x'])
    await assert.rejects(fetchPublicImage(url));
  await assert.rejects(fetchPublicImage('https://private.example.test/x', {
    resolve: async () => [{ address: '10.0.0.1', family: 4 }],
  }));
});

test('profile photos persist per grant/application and reject mismatched identities', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'facai-avatars-'));
  try {
    const settings = { applicationId: 'app', region: 'us' };
    const account = { id: 'grant', email: 'me@example.test', provider: 'google' };
    const profile = { sub: 'grant', email: account.email, picture: 'https://lh3.googleusercontent.com/a/photo' };
    const avatars = createMailboxAvatars({ directory, fetchImage: async () => png });
    await avatars.saveProfile(settings, account, { ...profile, email: 'wrong@example.test' });
    assert.equal(await avatars.profile(settings, account), null);
    await avatars.saveProfile(settings, account, profile);
    assert.equal(await avatars.profile(settings, account), avatarDataUrl(png));
    const reopened = createMailboxAvatars({ directory, fetchImage: async () => png });
    assert.equal(await reopened.profile(settings, account), avatarDataUrl(png));
    assert.equal(await reopened.profile(settings, { ...account, id: 'another' }), null);
    assert.equal(await reopened.profile({ ...settings, applicationId: 'another' }, account), null);
    const [name] = await readdir(join(directory, 'mailbox-avatars'));
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'mailbox-avatars', name), 'utf8')), {
      email: account.email, picture: profile.picture,
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('OAuth exchange extracts server-received photo metadata without a second token-info request', async () => {
  let profile;
  const claims = { sub: 'grant', email: 'me@example.test', picture: 'https://lh3.googleusercontent.com/a/photo' };
  const client = createNylasClient(async (url) => {
    assert.ok(url.endsWith('/v3/connect/token'));
    return Response.json({ grant_id: 'grant', id_token: 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature' });
  });
  assert.equal(await client.exchange({ region: 'us', applicationId: 'app', apiKey: 'fixture' },
    'http://localhost/callback', 'code', (value) => { profile = value; }), 'grant');
  assert.equal(profile.sub, 'grant');
  assert.equal(profile.picture, 'https://lh3.googleusercontent.com/a/photo');
});

test('reader prefers own profile and brand art over generated contact initials', async () => {
  const settings = { applicationId: 'app', revision: 'one', accounts: [{ id: 'grant', email: 'me@gmail.com' }] };
  let brands = 0;
  const read = createNylasMailApi({ now: Date.now, store: { read: async () => settings },
    client: { contacts: async () => { throw new Error('no contact permission'); } },
    avatars: { profile: async () => avatarDataUrl(png), brand: async () => { brands++; return avatarDataUrl(png); } },
  });
  const { accounts: [account] } = await read('/mail/accounts', new URLSearchParams());
  const call = (email) => read('/mail/contact-picture', new URLSearchParams({ account: account.id, email }));
  assert.equal((await call('me@gmail.com')).source, 'profile');
  assert.equal(brands, 0);
  assert.equal((await call('sender@example.test')).source, 'brand');
  assert.equal(brands, 1);
});

test('missing and malformed photo tokens report a diagnosis without breaking mailbox authorization', async () => {
  const profile = { sub: 'grant', email: 'me@example.test', iss: 'https://nylas.com',
    aud: 'https://api.us.nylas.com/v3', exp: Math.floor(Date.now() / 1000) + 3600 };
  for (const [token, status] of [[undefined, 'missing_id_token'], ['invalid', 'invalid_id_token'],
    ['header.' + Buffer.from(JSON.stringify(profile)).toString('base64url') + '.signature', 'missing_picture']]) {
    const client = createNylasClient(async () => Response.json({ grant_id: 'grant', id_token: token }));
    let saved;
    await client.exchange({ region: 'us', applicationId: 'app', apiKey: 'fixture' },
      'http://localhost/callback', 'code', (value) => { saved = value; });
    assert.equal(saved.captureStatus, status);
  }
});
