import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteRows,
  formatQuotePrice,
  localShipDate,
  shippingQuoteError,
} from '../../app/frontend/src/features/tools/shipping-rates-model.ts';

const q = (providerId, serviceName, currency, totalAmount, transitDays) => ({
  providerId,
  carrierName: providerId,
  serviceName,
  currency,
  totalAmount,
  transitDays,
  isSandbox: false,
  rateKind: 'account',
  surcharges: [],
});
const response = {
  carriers: [
    {
      providerId: 'fedex',
      success: true,
      quotes: [
        q('fedex', 'US expensive', 'USD', '20.00', '2'),
        q('fedex', 'China', 'CNY', '200', '5'),
        q('fedex', 'No amount', 'USD', null, null),
      ],
    },
    {
      providerId: 'ups',
      success: true,
      quotes: [
        q('ups', 'US cheap', 'USD', '10.00', '1'),
        q('ups', 'China cheap', 'CNY', '100', '3'),
        q('ups', 'Unknown currency', null, '2', null),
      ],
    },
    { providerId: 'yuntu', success: false, quotes: [q('yuntu', 'stale partial', 'CNY', '1', '1')] },
  ],
};

test('sorts only within currency groups, missing amounts last, ignores failed carrier payload', () => {
  assert.deepEqual(
    quoteRows(response, 'all', 'price').map((x) => x.serviceName),
    ['China cheap', 'China', 'US cheap', 'US expensive', 'No amount', 'Unknown currency'],
  );
});
test('carrier filter and time sorting keep valid quotes and unknown times last', () => {
  assert.deepEqual(
    quoteRows(response, 'ups', 'transit').map((x) => x.serviceName),
    ['US cheap', 'China cheap', 'Unknown currency'],
  );
  assert.deepEqual(quoteRows(response, 'yuntu', 'price'), []);
});
test('displays provider currency explicitly and never substitutes missing quote', () => {
  assert.equal(formatQuotePrice('20.00', 'USD'), '20.00 USD');
  assert.equal(formatQuotePrice(null, 'USD'), '—');
  assert.equal(formatQuotePrice('20', null), '20（币种未提供）');
  assert.equal(localShipDate(new Date(2026, 11, 26, 23)), '2026-12-26');
});

test('maps busy, disabled, invalid and failed quote errors into safe actionable feedback', () => {
  assert.match(shippingQuoteError({status:429,code:'shipping_quote_busy'}), /繁忙/);
  assert.match(shippingQuoteError({status:409,code:'shipping_tool_origin_unavailable'}), /发货地址/);
  assert.match(shippingQuoteError({status:409,code:'shipping_tool_unavailable'}), /停用/);
  assert.match(shippingQuoteError(new Error('provider raw details')), /稍后重试/);
});
