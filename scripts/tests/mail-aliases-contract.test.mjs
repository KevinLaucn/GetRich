import assert from 'node:assert/strict';
import test from 'node:test';
import { routes } from '../../app/contracts/http/routes.mjs';
import { zMailAliasesResponse } from '../../app/frontend/src/generated/api/validation-schema-mail.gen.ts';
import { requestApi } from '../../app/frontend/src/services/http-client.ts';
import { readMailboxAliases } from '../../app/frontend/src/services/integrations/mail.ts';

const account = 'a'.repeat(64);
// Rust MailAliasesResponse always includes providerSenderName and profiles.
// MailSendAsProfile skips omitted optional text values, but serializes both booleans.
const current = {
  aliases: ['alias@example.test'],
  providerSenderName: 'Primary',
  sendAsProfiles: [
    { email: 'first@example.test', displayName: 'Primary', isPrimary: true, isDefault: false },
    { email: 'alias@example.test', displayName: 'Alias', replyTo: 'reply@example.test',
      signature: '<p>Alias signature</p>', isPrimary: false, isDefault: true },
  ],
};
const legacy = { aliases: ['alias@example.test'], providerSenderName: null };

test('Gmail aliases accepts current Rust-shaped SendAs profiles and old server responses', async (t) => {
  let payload = current;
  const transport = t.mock.method(globalThis, 'fetch', async (request) => {
    const url = new URL(request.url);
    assert.equal(url.pathname, '/api/mail/aliases');
    assert.equal(url.searchParams.get('account'), account);
    assert.equal(request.method, 'GET');
    return Response.json(payload);
  });
  assert.equal(zMailAliasesResponse.safeParse(current).success, true);
  assert.equal(routes.mailAliases.response.safeParse(current).success, true);
  assert.deepEqual(await readMailboxAliases(account), current);
  payload = legacy;
  assert.deepEqual(await readMailboxAliases(account), legacy);
  // OpenAPI represents defaulted flags as optional and optional text as nullable.
  // Older servers may omit these fields; current Rust output omits absent text.
  const optional = {
    ...legacy,
    sendAsProfiles: [{ email: 'alias@example.test', displayName: null, signature: null }],
  };
  payload = optional;
  assert.equal(zMailAliasesResponse.safeParse(optional).success, true);
  assert.deepEqual(await readMailboxAliases(account), optional);
  assert.equal(transport.mock.callCount(), 3);
});

test('Gmail aliases rejects malformed/unknown identity fields without silently accepting them', async (t) => {
  let payload = { ...current, sendAsProfiles: [{ email: 123, isPrimary: false, isDefault: true }] };
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  const invalid = [
    payload,
    { ...current, sendAsProfiles: [{ ...current.sendAsProfiles[1], isDefault: 'true' }] },
    { ...current, sendAsProfiles: [{ ...current.sendAsProfiles[1], signature: 42 }] },
    { ...current, sendAsProfiles: [{ ...current.sendAsProfiles[1], arbitrary: 'unknown' }] },
    { ...current, unexpected: true },
  ];
  for (payload of invalid) {
    assert.equal(routes.mailAliases.response.safeParse(payload).success, false);
    await assert.rejects(requestApi('mailAliases', { query: { account } }), {
      status: 502, code: 'invalid_response',
    });
  }
  assert.equal(transport.mock.callCount(), invalid.length);
});
