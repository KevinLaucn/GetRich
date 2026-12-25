import assert from 'node:assert/strict';
import test from 'node:test';
import { officialVaultWebUrl } from '../../app/frontend/src/features/vault/vault-web-url.ts';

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
