import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesCRMQuery } from '../../app/frontend/src/features/crm/crm-filters.ts';
import { patchCRMRecords } from '../../app/frontend/src/features/crm/crm-browser-store.ts';
const rule = (field, operator, value, negated = false) => ({
  type: 'rule',
  path: [field],
  operator,
  value,
  negated,
});

test('official CRM filter query preserves AND/OR groups and ignores unfinished rules', () => {
  const row = { name: '白汐设计', sourceId: 'site', orderCount: 0 };
  assert.equal(matchesCRMQuery(row, rule('name', 'contains', '白汐')), true);
  assert.equal(matchesCRMQuery(row, rule('name', 'contains', '白汐', true)), false);
  assert.equal(matchesCRMQuery(row, rule('name', '', undefined)), null);
  assert.equal(matchesCRMQuery(row, rule('name', 'contains', '')), null);
  assert.equal(matchesCRMQuery(row, rule('orderCount', 'eq', 0)), true);
  assert.equal(matchesCRMQuery(row, rule('orderCount', 'between', [0])), null);
  assert.equal(matchesCRMQuery(row, rule('sales', 'gt', 0)), false);
  const rules = [rule('sourceId', 'is', 'etsy'), rule('name', 'starts_with', '白')];
  assert.equal(matchesCRMQuery(row, { type: 'group', combinator: 'or', rules }), true);
  assert.equal(matchesCRMQuery(row, { type: 'group', combinator: 'and', rules }), false);
  assert.equal(
    matchesCRMQuery(row, { type: 'group', combinator: 'or', rules: [rule('name', '', undefined)] }),
    null,
  );
});

test('bulk CRM updates only selected IDs and reject stale configuration', () => {
  const crm = {
    sources: [{ id: 'site' }],
    levels: [{ id: 'vip' }],
    contacts: [
      { id: 'a', name: '甲', sourceId: 'site' },
      { id: 'b', name: '乙' },
    ],
    companies: [{ id: 'co' }],
  };
  const next = patchCRMRecords(crm, 'contact', ['a'], 'levelId', 'vip');
  assert.equal(next.contacts[0].levelId, 'vip');
  assert.equal(next.contacts[1], crm.contacts[1]);
  assert.equal(next.companies, crm.companies);
  assert.equal(crm.contacts[0].levelId, undefined);
  assert.throws(() => patchCRMRecords(crm, 'contact', ['a'], 'levelId', 'deleted'));
  assert.throws(() => patchCRMRecords(crm, 'contact', ['a'], 'name', '改名'));
  assert.throws(() => patchCRMRecords(crm, 'contact', ['a'], 'sourceId', null));
  assert.equal(
    patchCRMRecords(crm, 'company', ['co'], 'owner', 'operator', [{ value: 'operator' }])
      .companies[0].owner,
    'operator',
  );
});
