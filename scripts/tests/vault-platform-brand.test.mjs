import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizedVaultWebsiteHost, resolveVaultPlatform, vaultPlatformGroup, vaultPlatformPresentation } from '../../app/frontend/src/features/vault/vault-platform-brand.ts';

const login = overrides => ({ type: 1, name: 'Example item', ...overrides });
const id = overrides => resolveVaultPlatform(login(overrides))?.id ?? null;

test('remote icon hosts only come from eligible literal HTTP(S) login URIs', () => {
  const host = overrides => vaultPlatformPresentation(login({ username: 'owner@provider.test', name: 'Gmail', ...overrides })).iconHost;
  const uri = 'https://Accounts.Google.com.:443/path?account=secret#hidden';
  assert.equal(host({ uri }), 'accounts.google.com');
  assert.equal(host({ uri, uris: [{ uri: 'androidapp://app.id' }, { uri, match: 4 }, { uri: 'http://real.example.test', match: 2 }] }), 'real.example.test');
  for (const bad of ['', 'gmail.com', 'https://user@google.com', 'https://google.com:8888',
    'https://127.0.0.1', 'https://localhost', 'https://%67mail.com', 'https://google.com/path x',
    'https://example.test-', 'https://example.' + 'a'.repeat(64),
    'https:///google.com', 'https://google.com\\@evil.test', 'mailto:name@gmail.com']) {
    assert.equal(host({ uri: bad }), null, bad);
  }
  assert.equal(host({}), null);
  for (const override of [{ restricted: true }, { reprompt: 1 }, { type: 2, hasApiKey: true }]) {
    assert.equal(host({ uri, ...override }), null);
  }
  for (const match of [4, 5, 6, '4']) assert.equal(host({ uri, uris: [{ uri, match }] }), null);
});

test('recognizes actual Gmail and Google account URIs independently of title or username', () => {
  for (const uri of ['gmail.com', 'www.gmail.com', 'https://gmail.com/', 'https://MAIL.GOOGLE.COM/mail/u/0/', 'https://gmail.com.:443/mail']) {
    assert.equal(id({ uri }), 'gmail', uri);
  }
  for (const uri of ['https://www.google.com/', 'google.com', 'accounts.google.com', 'https://accounts.google.com/signin']) {
    assert.equal(id({ uri, username: 'test' }), 'google', uri);
  }
  assert.equal(id({ name: 'GMAIL' }), 'gmail');
  assert.equal(id({ name: 'Google Mail' }), 'gmail');
  assert.equal(id({ uri: 'https://translate.google.com/' }), 'google-translate');
});

test('only literal primary website candidates participate in brand identification', () => {
  assert.equal(id({ uri: '', uris: [{ uri: '' }, { uri: 'https://mail.google.com/' }] }), 'gmail');
  assert.equal(id({ uri: 'https://gmail.com', uris: [{ uri: 'https://gmail.com', match: 4 }] }), null);
  assert.equal(id({ uris: [{ uri: '^https://gmail.com', match: 4 }, { uri: 'https://mail.google.com/' }] }), 'gmail');
  assert.equal(id({ uris: [{ uri: 'https://gmail.com', match: 5 }] }), null);
  assert.equal(id({ uris: [{ uri: 'https://unrelated.test' }, { uri: 'https://gmail.com' }] }), null);
});

test('unknown or unsafe websites cannot borrow a trusted brand from titles or email providers', () => {
  for (const uri of ['https://gmail.com.evil.test', 'https://evilgmail.com', 'https://gmail.com@evil.test', 'https://user@google.com', 'https://@google.com', 'file://gmail.com', 'javascript:google.com', 'data:text/html,google.com', 'https://gmaіl.com', 'https://%67mail.com', 'https://google.com:8443', 'http:google.com', 'https://google.com\\@evil.test', 'https:///google.com', '//google.com', 'google.com@evil.test']) {
    assert.equal(id({ uri, name: 'Gmail', username: 'account@gmail.com' }), null, uri);
  }
  assert.equal(id({ username: 'account@gmail.com' }), null);
  assert.equal(id({ uri: 'https://unknown.test', username: 'account@gmail.com', name: 'Google' }), null);
  assert.equal(id({ name: 'Not Gmail' }), null);
});

test('scope platform names to supported and viewable item types', () => {
  assert.equal(id({ name: 'Gmail', restricted: true }), null);
  assert.equal(id({ uri: 'https://gmail.com', reprompt: 1 }), null);
  assert.equal(id({ type: 3, name: 'Gmail' }), null);
  assert.equal(id({ type: 2, name: 'OpenAI' }), null);
  assert.equal(id({ type: 2, hasApiKey: true, name: 'OpenAI' }), 'openai');
});

test('use stable local grouping across aliases, distinguish Gmail from Google, retain unknown valid websites', () => {
  assert.deepEqual(vaultPlatformGroup(login({ uri: 'https://mail.google.com/mail' })), { id: 'brand:gmail', label: 'Gmail', brand: 'gmail' });
  assert.deepEqual(vaultPlatformGroup(login({ uri: 'gmail.com' })), { id: 'brand:gmail', label: 'Gmail', brand: 'gmail' });
  assert.deepEqual(vaultPlatformGroup(login({ uri: 'accounts.google.com' })), { id: 'brand:google', label: 'Google', brand: 'google' });
  assert.deepEqual(vaultPlatformGroup(login({ uri: 'https://Unknown.test/path?secret=test' })), { id: 'host:unknown.test', label: 'unknown.test' });
  assert.equal(vaultPlatformGroup(login({ uri: 'https://gmail.com', restricted: true })), null);
  assert.equal(normalizedVaultWebsiteHost('https://google.com:443/'), 'google.com');
});
