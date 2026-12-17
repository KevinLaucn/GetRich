import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  crmRows,
  defaultSources,
  sourceInUse,
  sourceName,
  validateSourceName,
  readCRM,
  saveCRM,
  validateLevelName,
  levelInUse,
  replaceCRMClassification,
} from '../../app/frontend/src/features/crm/crm-browser-store.ts';

test('classification editing updates names by ID, preserves customer records, and refuses invalid changes', () => {
  const crm = {
    sources: [{ id: 'source-a', name: '来源甲' }, { id: 'source-b', name: '来源乙' }],
    levels: [{ id: 'level-a', name: '等级甲' }],
    contacts: [{ id: 'c', sourceId: 'source-a', levelId: 'level-a' }],
    companies: [{ id: 'co', sourceId: 'source-b', levelId: 'level-a' }],
  };
  const renamed = replaceCRMClassification(crm, 'sources', [
    { id: 'source-b', name: ' 来源乙新名 ' }, crm.sources[0],
  ]);
  assert.equal(renamed.contacts, crm.contacts);
  assert.equal(crmRows(renamed, 'company')[0].channel, '来源乙新名');
  assert.equal(crmRows(crm, 'company')[0].channel, '来源乙');
  assert.throws(() => replaceCRMClassification(crm, 'sources', [crm.sources[0]]), /使用/);
  assert.throws(() => replaceCRMClassification(crm, 'levels', []), /使用/);
  assert.throws(() => replaceCRMClassification(crm, 'levels', [...crm.levels, { id: 'new', name: '等级甲' }]), /已存在/);
  assert.throws(() => replaceCRMClassification(crm, 'levels', [...crm.levels, { id: 'new', name: ' ' }]), /请输入/);
});

test('level rename and reorder preserve both contact and company assignments', () => {
  const crm = {
    sources: [],
    levels: [
      { id: 'b', name: '普通客户' },
      { id: 'a', name: '重点客户' },
    ],
    contacts: [{ id: 'c', levelId: 'a' }],
    companies: [{ id: 'co', levelId: 'a' }],
  };
  assert.equal(crmRows(crm, 'contact')[0].level, '重点客户');
  assert.equal(crmRows(crm, 'company')[0].level, '重点客户');
  assert.equal(levelInUse(crm, 'a'), true);
  assert.equal(levelInUse(crm, 'b'), false);
  assert.ok(validateLevelName(crm.levels, '重点客户'));
  assert.ok(validateLevelName(crm.levels, '未设置'));
  assert.ok(validateLevelName(crm.levels, ' '));
  assert.equal(validateLevelName(crm.levels, '重点客户', 'a'), '');
  assert.equal(
    crmRows({ ...crm, contacts: [{ id: 'c', levelId: null, level: '旧等级' }] }, 'contact')[0]
      .level,
    undefined,
  );
});

test('older CRM storage gains an empty level list without losing customer data', async () => {
  const saved = {
    sources: defaultSources,
    contacts: [{ id: 'existing-contact', name: '原客户' }],
    companies: [{ id: 'existing-company' }],
  };
  globalThis.localStorage = {
    getItem() {
      return JSON.stringify(saved);
    },
  };
  const migrated = (await import('../../app/frontend/src/features/crm/crm-browser-store.ts?levels-migration')).readCRM();
  assert.deepEqual(migrated, { ...saved, levels: [] });
  delete globalThis.localStorage;
});

test('source names reject empty, duplicate and reserved navigation labels', () => {
  assert.ok(validateSourceName(defaultSources, '  '));
  assert.ok(validateSourceName(defaultSources, 'etsy'));
  assert.ok(validateSourceName(defaultSources, '所有来源'));
  assert.equal(validateSourceName(defaultSources, 'ETSY', 'etsy'), '');
  assert.equal(validateSourceName(defaultSources, '展会'), '');
});

test('source rename and reorder preserve customer associations and unknown commercial fields', () => {
  const crm = {
    sources: [...defaultSources]
      .reverse()
      .map((source) => (source.id === 'etsy' ? { ...source, name: '平台店铺' } : source)),
    contacts: [{ id: 'c', name: '联系人', companyId: 'co', sourceId: 'etsy' }],
    companies: [{ id: 'co', name: '公司', sourceId: 'site' }],
  };
  const [contact] = crmRows(crm, 'contact');
  assert.equal(contact.company, '公司');
  assert.equal(contact.channel, '平台店铺');
  assert.equal(contact.orderCount, undefined);
  assert.equal(contact.sales, undefined);
  assert.equal(crmRows(crm, 'company')[0].contactCount, 1);
  assert.equal(sourceInUse(crm, 'etsy'), true);
  assert.equal(sourceInUse(crm, 'whatsapp'), false);
  assert.equal(sourceName(crm, 'missing'), '未设置');
});

test('CRM joins preserve row order and recompute missing, shared and reassigned links', () => {
  const crm = {
    sources: [], levels: [],
    contacts: [
      { id: '1', companyId: 'b' }, { id: '2', companyId: null },
      { id: '3', companyId: 'b' }, { id: '4', companyId: 'missing' },
    ],
    companies: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }],
  };
  assert.deepEqual(crmRows(crm, 'contact').map((row) => row.company), ['乙', undefined, '乙', undefined]);
  assert.deepEqual(crmRows(crm, 'company').map((row) => row.contactCount), [0, 2]);
  const reassigned = { ...crm, contacts: [{ id: '1', companyId: 'a' }, ...crm.contacts.slice(1)] };
  assert.deepEqual(crmRows(reassigned, 'company').map((row) => row.contactCount), [1, 1]);
  assert.equal(crmRows(reassigned, 'contact')[0].company, '甲');
});

test('failed browser writes do not mutate the observable CRM snapshot', () => {
  const before = readCRM();
  globalThis.localStorage = {
    setItem() {
      throw new Error('quota');
    },
  };
  assert.throws(() => saveCRM({ ...before, sources: [] }), /quota/);
  assert.equal(readCRM(), before);
  let stored;
  globalThis.localStorage = {
    setItem(key, value) {
      stored = JSON.parse(value);
    },
  };
  saveCRM({ ...before, sources: [...before.sources].reverse() });
  assert.deepEqual(readCRM().sources, stored.sources);
  delete globalThis.localStorage;
});
