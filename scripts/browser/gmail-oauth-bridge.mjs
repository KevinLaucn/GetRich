import assert from 'node:assert/strict';

// A Google redirect only carries the Lax OAuth cookie. Validate the actual
// same-origin document before simulating the navigation made by its script.
// Never attach the administrator's Strict cookie to the cross-site request.
export function gmailOAuthFinishPath(path, response) {
  const get = name => response.headers.get?.(name) ?? response.headers[name];
  assert.equal(response.status, 200, 'Cross-site callback must return a same-origin bridge');
  assert.equal(get('location') ?? undefined, undefined, 'A redirect would retain the cross-site chain');
  assert.match(get('content-type') ?? '', /^text\/html\b/);
  assert.equal(get('cache-control'), 'no-store');
  assert.equal(get('referrer-policy'), 'no-referrer');
  const body = response.body;
  const script = body.match(/<script nonce="([0-9a-f]{32})">([^<]+)<\/script>/);
  assert.ok(script, 'OAuth bridge must contain a nonce-bound navigation script');
  const [, nonce, source] = script;
  assert.ok(get('content-security-policy')?.includes(`script-src 'nonce-${nonce}'`));
  assert.ok(get('content-security-policy')?.includes("default-src 'none'"));
  assert.match(source, /new URL\(window\.location\.href\);\s*url\.searchParams\.set\('finish', '1'\);\s*window\.location\.replace\(url\.pathname \+ url\.search\);/);
  const callback = new URL(path, 'https://fixture.example.test');
  callback.searchParams.set('finish', '1');
  return callback.pathname + callback.search;
}
