import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dataSourceOptions,
  usesEmptyData,
  usesExampleData,
  usesLiveData,
} from '../../app/frontend/src/config/data-source.ts';
import {
  readLocalProfile,
  saveLocalProfile,
} from '../../app/frontend/src/services/auth/local-profile.ts';
import {
  filterSettingsGroups,
  settingsSectionFromPath,
} from '../../app/frontend/src/pages/settings/settings-sections.ts';

test('data source settings have a direct route and can be found by the prior wording', () => {
  assert.equal(settingsSectionFromPath('/app/settings/data-source'), 'data-source');
  const matches = filterSettingsGroups('模拟 生产');
  assert.equal(matches[0]?.title, '开发者');
  assert.deepEqual(
    matches[0]?.sections.map(({ id }) => id),
    ['data-source'],
  );
});

test('mail source survives reload without touching sample mail or other accounts', () => {
  const saved = new Map([['sample-fixture-cache', '[{"id":"sample-draft"}]']]);
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    },
  });
  try {
    const email = 'first@example.test';
    const profile = readLocalProfile(email);
    assert.equal(usesExampleData(profile), true);
    assert.equal(saveLocalProfile(email, { ...profile, font: 'system', dataSource: 'live' }), true);
    assert.equal(usesExampleData(readLocalProfile(email)), false);
    assert.equal(readLocalProfile(email).font, 'system');
    assert.equal(usesLiveData(readLocalProfile(email)), true);
    assert.equal(saveLocalProfile(email, { ...profile, dataSource: 'empty' }), true);
    assert.equal(usesEmptyData(readLocalProfile(email)), true);
    assert.equal(usesExampleData(readLocalProfile(email)), false);
    assert.equal(usesLiveData(readLocalProfile(email)), false);
    assert.deepEqual(
      dataSourceOptions.map(({ value }) => value),
      ['empty', 'sample', 'live'],
    );
    assert.equal(usesExampleData(readLocalProfile('other@example.test')), true);
    assert.equal(saved.get('sample-fixture-cache'), '[{"id":"sample-draft"}]');
    saveLocalProfile(email, { ...profile, dataSource: 'invalid' });
    assert.equal(readLocalProfile(email).dataSource, 'sample');
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  }
});

test('real CRM starts empty, stores separate records and does not inherit sample options', async () => {
  const { crmStorageKey, readCRM, saveCRM } = await import('../../app/frontend/src/features/crm/crm-browser-store.ts');
  const email = 'ops@example.test';
  const example = crmStorageKey({ dataSource: 'sample' }, email);
  const real = crmStorageKey({ dataSource: 'live' }, email);
  const other = crmStorageKey({ dataSource: 'live' }, 'second@example.test');
  assert.notEqual(example, real);
  assert.notEqual(real, other);
  assert.ok(readCRM(example).sources.some(({ name }) => name === 'ETSY'));
  assert.deepEqual(readCRM(real), { sources: [], levels: [], contacts: [], companies: [] });
  const record = {
    ...readCRM(real),
    sources: [{ id: 'actual', name: '官网表单' }],
    contacts: [{ id: 'own-contact', name: 'CRM 隔离测试', sourceId: 'actual' }],
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const writes = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => writes.get(key) ?? null,
      setItem: (key, val) => writes.set(key, val),
    },
  });
  try {
    saveCRM(record, real);
    assert.deepEqual(JSON.parse(writes.get(real)), record);
    assert.equal(writes.has(example), false);
    assert.equal(
      readCRM(example).contacts.some(({ id }) => id === 'own-contact'),
      false,
    );
    assert.deepEqual(readCRM(other).contacts, []);
    const blank = crmStorageKey({ dataSource: 'empty' }, email);
    assert.equal(blank, null);
    assert.deepEqual(readCRM(blank), { sources: [], levels: [], contacts: [], companies: [] });
    assert.throws(() => saveCRM(record, blank));
    assert.equal(writes.size, 1);
    assert.deepEqual(readCRM(real), record);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
