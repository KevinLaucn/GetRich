import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearNylasAuthOutcome,
  hasAuthorizedNylasMailbox,
  matchesNylasConfiguration,
  nylasSetupMode,
  readNylasAuthOutcome,
  savedNylasVerification,
} from '../../frontend/src/features/integrations/nylasSetupState.js';

const stored = {
  name: 'Nylas fixture',
  region: 'us',
  accounts: [],
};
const unchanged = { name: stored.name, region: stored.region, apiKey: '' };

test('saved and unchanged application is verified without re-entering a secret', () => {
  assert.equal(matchesNylasConfiguration(unchanged, null), false);
  assert.equal(matchesNylasConfiguration(unchanged, stored), true);
  assert.deepEqual(savedNylasVerification, { config: 'valid', provider: 'verified' });
});

test('editing settings or replacing credentials requires a fresh provider test', () => {
  for (const edit of [{ name: 'Renamed' }, { region: 'eu' }, { apiKey: 'fixture-key' }]) {
    assert.equal(matchesNylasConfiguration({ ...unchanged, ...edit }, stored), false);
  }
});

test('server-managed mailbox setup never falls through to a credential form', () => {
  assert.equal(nylasSetupMode(true, 'loading', null), 'loading');
  assert.equal(nylasSetupMode(true, 'failed', null), 'unavailable');
  assert.equal(nylasSetupMode(true, 'ready', null), 'unavailable');
  assert.equal(nylasSetupMode(true, 'ready', { managed: true, configured: null }), 'managed');
  assert.equal(nylasSetupMode(true, 'ready', { managed: true, configured: stored }), 'managed');
  assert.equal(nylasSetupMode(true, 'ready', { configured: stored }), 'manual');
  assert.equal(nylasSetupMode(false, null, null), 'manual');
});

test('OAuth result is transient; a stored account establishes mailbox authorization', () => {
  const redirected = new URL(
    'http://localhost:4180/settings/connections?category=mail&nylas=connected#details',
  );
  assert.equal(readNylasAuthOutcome(redirected.search), 'connected');
  assert.equal(clearNylasAuthOutcome(redirected), '/settings/connections?category=mail#details');
  assert.equal(readNylasAuthOutcome('?category=mail'), null);
  assert.equal(readNylasAuthOutcome('?nylas=unsupported'), null);
  assert.equal(hasAuthorizedNylasMailbox(stored), false);
  assert.equal(hasAuthorizedNylasMailbox({ ...stored, accounts: [{}] }), true);
});
