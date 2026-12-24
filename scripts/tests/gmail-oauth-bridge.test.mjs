import assert from 'node:assert/strict';
import test from 'node:test';
import { gmailOAuthFinishPath } from '../browser/gmail-oauth-bridge.mjs';

const nonce = 'f'.repeat(32);
const path = '/api/integrations/gmail/callback?state=fixture&code=abc%2Bdef';
const response = () => ({
  status: 200,
  headers: new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'`,
  }),
  body: `<!doctype html><script nonce="${nonce}">const url = new URL(window.location.href); url.searchParams.set('finish', '1'); window.location.replace(url.pathname + url.search);</script>`,
});

test('OAuth bridge preserves state and code when starting same-origin navigation', () => {
  const finish = gmailOAuthFinishPath(path, response());
  assert.equal(finish, path + '&finish=1');
});

test('OAuth bridge rejects a redirect, absent nonce protection and missing navigation', () => {
  assert.throws(() => gmailOAuthFinishPath(path, { ...response(), status: 302 }), /same-origin bridge/);
  const insecure = response();
  insecure.headers.delete('content-security-policy');
  assert.throws(() => gmailOAuthFinishPath(path, insecure));
  assert.throws(() => gmailOAuthFinishPath(path, { ...response(), body: '<html>ok</html>' }), /nonce-bound/);
});
