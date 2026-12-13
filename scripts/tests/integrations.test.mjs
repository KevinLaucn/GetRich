import assert from 'node:assert/strict';
import test from 'node:test';
import {
  integrationCategories,
  integrationCategoryFromLocation,
  listIntegrationStatuses,
} from '../../frontend/src/services/integrations/index.js';

test('integration directory contains each service once, including the mailbox and logistics listings', () => {
  const all = listIntegrationStatuses();
  assert.equal(all.length, 6);
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  assert.ok(all.every(({ connectionStatus }) => connectionStatus === 'not_connected'));
  const categorized = integrationCategories
    .slice(1)
    .flatMap(({ id }) => listIntegrationStatuses(id));
  assert.deepEqual(categorized.map(({ id }) => id).sort(), all.map(({ id }) => id).sort());
});

test('email integration is a directory tab, independent of mail preferences', () => {
  assert.equal(integrationCategoryFromLocation('connections', '?category=mail'), 'mail');
  assert.equal(integrationCategoryFromLocation('shipping', ''), 'shipping');
  assert.equal(integrationCategoryFromLocation('connections', '?category=commerce'), 'commerce');
  assert.equal(integrationCategoryFromLocation('connections', '?category=website'), 'website');
  assert.equal(integrationCategoryFromLocation('connections', '?category=invalid'), 'all');
});
