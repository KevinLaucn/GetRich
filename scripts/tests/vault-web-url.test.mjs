import assert from 'node:assert/strict';
import test from 'node:test';
import { officialVaultWebUrl, vaultSiteIconUrl } from '../../app/frontend/src/features/vault/vault-web-url.ts';

test('uses only the configured root or exact vault subpath and normalizes trailing slash', () => {
  assert.equal(officialVaultWebUrl('https://vault.example.test'),'https://vault.example.test/');
  assert.equal(officialVaultWebUrl('https://vault.example.test/vault'),'https://vault.example.test/vault/');
  assert.equal(officialVaultWebUrl('https://vault.example.test/vault/'),'https://vault.example.test/vault/');
  assert.equal(officialVaultWebUrl('https://other.example.test:443/vault'),'https://other.example.test/vault/');
});
test('rejects non-HTTPS, URL data, encoded or arbitrary prefixes and nonstandard ports', () => {
  for(const url of ['','http://127.0.0.1:8222','javascript:alert(1)','https://vault.example.test:8222','https://@vault.example.test','https://a:b@vault.example.test','https://vault.example.test/vault?token=fake','https://vault.example.test/vault/#fragment','https://vault.example.test/%76ault','https://vault.example.test/vault/../','https://vault.example.test/vault//','https://vault.example.test\\@evil.test','https://vault.example.test\n'])assert.equal(officialVaultWebUrl(url),null,url);
});

import { vaultLoginWebsite } from '../../app/frontend/src/features/vault/vault-web-url.ts';
test('opens only explicit literal login URLs, skipping regex, never and unsafe schemes',()=>{
  assert.equal(vaultLoginWebsite([{uri:'facebook.com'}]),'https://facebook.com/');
  assert.equal(vaultLoginWebsite([{uri:'https://example.test',match:4},{uri:'https://other.example.test',match:5},{uri:'https://safe.example.test/login',match:3}]),'https://safe.example.test/login');
  for(const uri of ['javascript:alert(1)','file:///tmp/test','otpauth://totp/x','https://a:b@example.test','https://@example.test','https://example.test\\@evil.test','https://example.test\n'])assert.equal(vaultLoginWebsite([{uri}]),null,uri);
});

test('site icon URLs contain only a normalized literal host under the configured vault mount', () => {
  assert.equal(vaultSiteIconUrl('https://vault.example.test/vault', 'immersivetranslate.com')?.href,
    'https://vault.example.test/vault/icons/immersivetranslate.com/icon.png');
  assert.equal(vaultSiteIconUrl('https://vault.example.test', 'www.jiufanglogistics.cn')?.href,
    'https://vault.example.test/icons/www.jiufanglogistics.cn/icon.png');
  for (const host of ['https://example.com', 'example.com/path', 'example.com?token=secret',
    'name@example.com', 'example.com#x', 'example.com:443', 'EXAMPLE.com', '127.0.0.1',
    'localhost', '../example.com', 'example.com%2f..', 'example.com\\foo']) {
    assert.equal(vaultSiteIconUrl('https://vault.example.test/vault', host), null, host);
  }
  for (const origin of ['http://vault.example.test', 'https://vault.example.test/other',
    'https://name@vault.example.test/vault', 'https://vault.example.test/vault?secret=x']) {
    assert.equal(vaultSiteIconUrl(origin, 'example.com'), null, origin);
  }
});
