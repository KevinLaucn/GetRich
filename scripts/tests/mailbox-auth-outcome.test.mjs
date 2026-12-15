import assert from 'node:assert/strict';
import test from 'node:test';
import { clearNylasAuthOutcome, readNylasAuthOutcome } from '../../app/frontend/src/features/mail/mailbox-auth-outcome.ts';

test('OAuth result is transient and preserves other URL parameters', () => {
  const redirected = new URL(
    'http://localhost:4180/app/settings/connections?category=mail&nylas=connected#details',
  );
  assert.equal(readNylasAuthOutcome(redirected.search), 'connected');
  assert.equal(
    clearNylasAuthOutcome(redirected),
    '/app/settings/connections?category=mail#details',
  );
  assert.equal(readNylasAuthOutcome('?category=mail'), null);
  assert.equal(readNylasAuthOutcome('?nylas=unsupported'), null);
});
