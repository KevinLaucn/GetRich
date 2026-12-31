import assert from 'node:assert/strict';
import test from 'node:test';
import { indexVaultItems } from '../../app/frontend/src/features/vault/vault-category-index.ts';

const login = (id, extra = {}) => ({
  id, type: 1, name: id, uri: 'https://shared.example.test', ...extra,
});

test('vault counts and filters share the same items and preserve overlapping categories', () => {
  const first = login('first', { folderId: 'work', favorite: true, hasTotp: true });
  const second = login('second', { uri: 'shared.example.test/login' });
  const api = { id: 'api', name: 'OpenAI', type: 2, hasApiKey: true, folderId: 'work' };
  const { buckets, platforms, links } = indexVaultItems([first, second, api]);
  assert.equal(links.get(first).website, 'https://shared.example.test/');
  assert.equal(links.get(second).website, 'https://shared.example.test/login');
  assert.equal(links.get(second).platform.id, 'host:shared.example.test');
  assert.equal(links.get(api).website, null);
  assert.deepEqual([...platforms.keys()], ['host:shared.example.test', 'brand:openai']);
  assert.deepEqual(buckets.get('all'), [first, second, api]);
  assert.deepEqual(buckets.get('folder:work'), [first, api]);
  assert.deepEqual(buckets.get('folder:none'), [second]);
  for (const key of ['favorite', 'totp']) assert.deepEqual(buckets.get(key), [first]);
  for (const key of ['api', '2', 'platform:brand:openai']) assert.deepEqual(buckets.get(key), [api]);
  for (const key of ['1', 'platform:host:shared.example.test']) {
    assert.deepEqual(buckets.get(key), [first, second]);
    assert.equal(buckets.get(key)[0], first);
  }
});

test('trash wins over archive, and restricted sites never become platform rows', () => {
  const archived = login('archived', { archivedDate: 'date', hasTotp: true, favorite: true });
  const deleted = { ...archived, id: 'deleted', deletedDate: 'date' };
  const restricted = login('restricted', { restricted: true });
  const reprompt = login('reprompt', { reprompt: 1 });
  const { buckets, platforms, links } = indexVaultItems([archived, deleted, restricted, reprompt]);
  for (const item of [restricted, reprompt]) {
    assert.deepEqual(links.get(item), { platform: null, website: null, iconHost: null });
  }
  assert.equal(platforms.size, 0);
  assert.deepEqual(buckets.get('archive'), [archived]);
  assert.deepEqual(buckets.get('trash'), [deleted]);
  assert.deepEqual(buckets.get('all'), [restricted, reprompt]);
  assert.deepEqual(buckets.get('folder:none'), [restricted, reprompt]);
  assert.ok(!buckets.has('totp') && !buckets.has('favorite'));
  assert.equal(indexVaultItems([]).buckets.size, 0);
});

test('remote icons use the actual login host and preserve merged platform counts', () => {
  const first = login('first', { uri: 'https://MAIL.google.com/mail?secret=hidden#never' });
  const alias = login('alias', { uri: 'https://www.gmail.com' });
  const same = login('same', { uri: 'http://mail.google.com/login' });
  const single = indexVaultItems([first, same]);
  assert.equal(single.platforms.get('brand:gmail').iconHost, 'mail.google.com');
  const { buckets, platforms, links } = indexVaultItems([first, alias, same]);
  assert.deepEqual(buckets.get('platform:brand:gmail'), [first, alias, same]);
  assert.equal(platforms.get('brand:gmail').iconHost, null);
  assert.equal(links.get(first).iconHost, 'mail.google.com');
  assert.equal(links.get(alias).iconHost, 'www.gmail.com');
  const named = login('Gmail', { uri: '' });
  const local = indexVaultItems([named, first]);
  assert.equal(local.platforms.get('brand:gmail').iconHost, null);
  assert.equal(local.links.get(named).iconHost, null);
});
