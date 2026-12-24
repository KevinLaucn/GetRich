import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMailAuthOutcome, readMailAuthOutcome } from '../../app/frontend/src/features/mail/mailbox-auth-outcome.ts';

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
