import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyCustomsDeclaration,
  hasCrossBorderCustoms,
  parseCustomsDeclaration,
} from '../../app/frontend/src/components/common/shipping-customs-model.ts';

const complete = {
  description: ' Printed cards ',
  countryOfManufacture: 'CN',
  quantity: '2',
  netWeightKg: '1',
  declaredValue: '20.50',
  declaredCurrency: 'usd',
  dutiesPayer: 'sender',
};
test('empty customs declaration permits other carriers; partial fields cannot be submitted', () => {
  assert.deepEqual(parseCustomsDeclaration(emptyCustomsDeclaration(), 2), {});
  assert.ok(
    parseCustomsDeclaration({ ...emptyCustomsDeclaration(), description: 'cards' }, 2).error,
  );
  assert.equal(hasCrossBorderCustoms('CN', 'US', ['fedex', 'ups']), true);
  assert.equal(hasCrossBorderCustoms('CN', 'CN', ['fedex']), false);
  assert.equal(hasCrossBorderCustoms('CN', 'US', ['ups']), true);
  assert.equal(hasCrossBorderCustoms('CN', 'US', ['yuntu']), false);
});
test('valid customs uses actual values, numeric quantity and uppercase currency', () => {
  assert.deepEqual(parseCustomsDeclaration(complete, 2).declaration, {
    description: 'Printed cards',
    countryOfManufacture: 'CN',
    quantity: 2,
    netWeightKg: 1,
    declaredValue: 20.5,
    declaredCurrency: 'USD',
    dutiesPayer: 'sender',
  });
});
test('gross weight and net weight check handles lb; invalid number fields rejected', () => {
  assert.ok(parseCustomsDeclaration(complete, 2, 'lb').error);
  assert.ok(parseCustomsDeclaration(complete, 3, 'lb').declaration);
  for (const value of ['0', '-2', '1.2', 'Infinity'])
    assert.ok(parseCustomsDeclaration({ ...complete, quantity: value }, 2).error);
  assert.ok(parseCustomsDeclaration({ ...complete, declaredValue: '0' }, 2).error);
  assert.ok(parseCustomsDeclaration({ ...complete, description: 'x'.repeat(451) }, 2).error);
});
