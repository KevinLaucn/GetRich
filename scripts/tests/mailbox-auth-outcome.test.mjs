import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMailAuthOutcome, readMailAuthOutcome } from '../../app/frontend/src/features/mail/mailbox-auth-outcome.ts';
import { routes } from '../../app/contracts/http/routes.mjs';
import { zMailAccountsResponse } from '../../app/frontend/src/generated/api/validation-schema-core.gen.ts';

test('OAuth result is transient and preserves other URL parameters', () => {
  const redirected = new URL(
    'http://localhost:4180/app/settings/connections?category=mail&gmail=connected#details',
  );
  assert.equal(readMailAuthOutcome(redirected.search), 'connected');
  assert.equal(
    clearMailAuthOutcome(redirected),
    '/app/settings/connections?category=mail#details',
  );
  assert.equal(readMailAuthOutcome('?category=mail'), null);
  assert.equal(readMailAuthOutcome('?gmail=unsupported'), null);
});

test('Gmail OAuth distinguishes read-only success from consent that left the grant unchanged', () => {
  const partial = new URL('https://example.test/app/settings/mail?gmail_oauth=connected_read_only');
  assert.equal(readMailAuthOutcome(partial.search), 'connected_read_only');
  assert.equal(clearMailAuthOutcome(partial), '/app/settings/mail');
  assert.equal(readMailAuthOutcome('?gmail_oauth=insufficient_scope'), 'insufficient_scope');
});

test('Gmail mailbox lifecycle fields are accepted by both the generated and existing compatibility contract', () => {
  const payload = {accounts: [
    {id: 'a'.repeat(64), email: 'active@example.test', provider: 'google', authStatus: 'active', canWrite: true},
    {id: 'b'.repeat(64), email: 'reauth@example.test', provider: 'google', authStatus: 'reauth_required', reauthReason: 'provider_auth', canWrite: false},
  ]};
  assert.equal(zMailAccountsResponse.safeParse(payload).success, true);
  assert.equal(routes.mailAccounts.response.safeParse(payload).success, true);
});
