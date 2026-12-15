import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardUsdOrders } from '../../app/frontend/src/services/dashboard.ts';

test('USD order overview excludes foreign currencies and compares equal-length windows', () => {
  const now = new Date(2026, 11, 12, 12);
  const fixtures = {
    sales: [
      { date: '2026-12-12', channel: 'Etsy', currency: 'USD', amount: 10.01 },
      { date: '2026-12-06', channel: 'Etsy', currency: 'USD', amount: 2.02 },
      { date: '2026-12-12', channel: '亚马逊', currency: 'EUR', amount: 700 },
      { date: '2026-12-07', channel: '独立站', currency: 'USD', amount: 3.03 },
      { date: '2026-12-05', channel: '独立站', currency: 'USD', amount: 1.25 },
      { date: '2026-11-28', channel: '独立站', currency: 'USD', amount: 99 },
    ],
  };
  const week = dashboardUsdOrders('近 7 天', { now, fixtures });
  assert.deepEqual(
    week.channels.map(({ cents, orders }) => [cents, orders]),
    [
      [1203, 2],
      [0, 0],
      [303, 1],
    ],
  );
  assert.equal(week.cents, 1506);
  assert.equal(week.orders, 3);
  assert.equal(week.previousCents, 125);
  assert.equal(week.window.previousStart, '2026-11-29');
  assert.equal(dashboardUsdOrders('今天', { now, fixtures }).cents, 1001);
});
