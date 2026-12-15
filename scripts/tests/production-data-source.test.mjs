import assert from 'node:assert/strict';
import test from 'node:test';

test('release data mode defaults to live without treating live records as examples', async () => {
  globalThis.__GETRICH_PRODUCTION_BUILD__ = true;
  try {
    const mode = await import('../../app/frontend/src/config/data-source.ts?production-test');
    assert.equal(mode.defaultDataSource, 'live');
    assert.equal(mode.normalizeDataSource(undefined), 'live');
    assert.equal(mode.normalizeDataSource('invalid'), 'live');
    assert.equal(mode.usesLiveData(), true);
    assert.equal(mode.usesExampleData(), false);
    assert.equal(mode.usesExampleData({ dataSource: 'live' }), false);
    assert.equal(mode.usesExampleData({ dataSource: 'sample' }), true);
    assert.equal(mode.usesExampleData({ dataSource: 'empty' }), false);
  } finally {
    delete globalThis.__GETRICH_PRODUCTION_BUILD__;
  }
});

test('development still has sample as its default', async () => {
  const mode = await import('../../app/frontend/src/config/data-source.ts?development-test');
  assert.equal(mode.defaultDataSource, 'sample');
  assert.equal(mode.usesExampleData(), true);
  assert.equal(mode.usesExampleData({ dataSource: 'live' }), false);
});
