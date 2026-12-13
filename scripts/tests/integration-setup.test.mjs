import assert from 'node:assert/strict';
import test from 'node:test';
import { listIntegrationStatuses } from '../../frontend/src/services/integrations/index.js';
import {
  checkIntegrationDraft,
  createIntegrationDraft,
} from '../../frontend/src/services/integrations/index.js';
import {
  getIntegrationSetup,
  integrationProviders,
  integrationAuthLabels,
} from '../../frontend/src/config/integrations/index.js';

test('every listed integration uses the shared setup but only requests relevant fields', () => {
  for (const app of listIntegrationStatuses()) {
    assert.ok(getIntegrationSetup(app.id));
    assert.equal(createIntegrationDraft(app).name, app.name);
  }
  assert.deepEqual(
    getIntegrationSetup('nylas').fields.map(({ id }) => id),
    ['region', 'apiKey'],
  );
  assert.equal(getIntegrationSetup('etsy').fields, undefined);
  assert.equal(getIntegrationSetup('site-analytics').method, 'pending');
});

test('draft validation preserves independent state and cannot claim a successful provider test', () => {
  const setup = getIntegrationSetup('nylas');
  const draft = createIntegrationDraft({ id: 'nylas', name: 'Nylas' });
  assert.deepEqual(Object.keys(checkIntegrationDraft(setup, draft, true).errors), [
    'region',
    'apiKey',
  ]);
  assert.equal(checkIntegrationDraft(setup, { ...draft, region: 'us' }, false).config, 'blocked');
  assert.equal(
    checkIntegrationDraft(setup, { ...draft, region: 'not-a-region', apiKey: 'fixture' }, true)
      .config,
    'invalid',
  );
  const result = checkIntegrationDraft(setup, { ...draft, region: 'eu', apiKey: 'fixture' }, true);
  assert.deepEqual(result, { errors: {}, config: 'valid', provider: 'unavailable' });
  assert.equal(draft.apiKey, '');
});

test('registered provider descriptors are canonical and public catalog omits form schema', () => {
  assert.equal(new Set(integrationProviders.map(({ id }) => id)).size, integrationProviders.length);
  for (const provider of integrationProviders) {
    assert.match(provider.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(Object.hasOwn(integrationAuthLabels, provider.setup.method));
    const fields = provider.setup.fields ?? [];
    assert.equal(new Set(fields.map(({ id }) => id)).size, fields.length);
    assert.ok(fields.every(({ id }) => id !== 'name'));
  }
  assert.equal(getIntegrationSetup('constructor'), null);
  assert.ok(listIntegrationStatuses().every((app) => !Object.hasOwn(app, 'setup')));
});
