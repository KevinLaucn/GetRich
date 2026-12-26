import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantPlan } from '../../app/frontend/src/services/assistant-demo.ts';
import {
  dashboardSummary,
  dashboardWorkspace,
  dashboardWindow,
  dashboardFixtures,
  HOME_RANGES,
} from '../../app/frontend/src/services/dashboard.ts';
import {
  dashboardModules,
  defaultDashboardModules,
  normalizeDashboardModules,
} from '../../app/frontend/src/pages/dashboard/dashboard-layout.ts';
const now = new Date('2026-12-12T04:00:00Z');
test('home assistant keeps form counts but no longer reports synthetic order counts', () => {
  const summary = dashboardSummary('近 7 天');
  const plan = assistantPlan({ route: 'home', question: '汇总近 7 天经营数据' });
  assert.match(plan.text, /真实订单数据尚未接入/);
  assert(plan.text.includes(`${summary.formCount} 份表单`));
  assert(!plan.text.includes('低库存'));
});

test('date windows use Shanghai calendar and equal-length preceding periods', () => {
  assert.deepEqual(dashboardWindow('今天', new Date('2026-12-11T18:00:00Z')), {
    start: '2026-12-12',
    end: '2026-12-12',
    length: 1,
    previousStart: '2026-12-11',
    previousEnd: '2026-12-11',
  });
  assert.equal(dashboardWindow('近 7 天', now).previousEnd, '2026-12-05');
  const month = dashboardWindow('本月', new Date('2026-03-31T04:00:00Z'));
  assert.equal(month.length, 31);
  assert.equal(
    (Date.parse(month.previousEnd) - Date.parse(month.previousStart)) / 86400000 + 1,
    31,
  );
});
test('channel orders, daily trend, revenue currencies and country shares use the same population', () => {
  const fixtures = dashboardFixtures(now);
  assert.deepEqual(fixtures.sales, []);
  assert.deepEqual(fixtures.traffic, []);
  fixtures.sales = [
    {
      date: '2026-12-12',
      channel: 'Etsy',
      currency: 'USD',
      amount: 12,
      country: '美国',
      product: 'A',
      quantity: 1,
    },
    {
      date: '2026-12-10',
      channel: 'Etsy',
      currency: 'EUR',
      amount: 20,
      country: '德国',
      product: 'A',
      quantity: 2,
    },
    {
      date: '2026-12-01',
      channel: '亚马逊',
      currency: 'USD',
      amount: 30,
      country: '美国',
      product: 'B',
      quantity: 1,
    },
  ];
  for (const range of HOME_RANGES) {
    const summary = dashboardSummary(range, { now, fixtures });
    assert.equal(
      summary.channels.reduce((sum, row) => sum + row.orders, 0),
      summary.totalOrders,
    );
    assert.equal(
      summary.trend.reduce((sum, row) => sum + row.total, 0),
      summary.totalOrders,
    );
    for (const channel of summary.channels) {
      const rows = fixtures.sales.filter(
        (row) =>
          row.channel === channel.channel &&
          row.date >= summary.window.start &&
          row.date <= summary.window.end,
      );
      for (const [currency, total] of Object.entries(channel.revenue))
        assert.equal(
          total,
          rows.filter((row) => row.currency === currency).reduce((sum, row) => sum + row.amount, 0),
        );
    }
    for (const row of summary.countries)
      assert.equal(row.share, (row.orders / summary.totalOrders) * 100);
    assert(summary.countries.length <= 5);
  }
});
test('current backlog and today new chats stay fixed when date or product channel changes', () => {
  const summaries = HOME_RANGES.map((range) => dashboardSummary(range, { now }));
  for (const summary of summaries)
    assert.deepEqual(summary.communicationGroups, summaries[0].communicationGroups);
  assert(summaries[0].communicationGroups[0].items.some((row) => row.date < '2026-12-01'));
  assert.equal(summaries[0].formCount, 3);
  assert.notEqual(summaries[0].formCount, summaries[0].communicationGroups[1].items.length);
});
test('form records retain complete detail and latest three respect the selected period', () => {
  const summary = dashboardSummary('近 7 天', { now });
  assert.equal(summary.formCount, 5);
  assert.equal(summary.latestForms.length, 3);
  for (const form of summary.latestForms) {
    for (const key of ['customer', 'date', 'time', 'contact', 'quantity', 'spec', 'note', 'files'])
      assert.notEqual(form[key], undefined);
  }
  const products = summary.products['Etsy'];
  assert(products.every((row, index) => !index || products[index - 1].quantity >= row.quantity));
});
test('empty sales data yields zero rows without invalid shares or revenue totals', () => {
  const summary = dashboardSummary('今天', {
    now,
    fixtures: { sales: [], traffic: [], forms: [], communications: [] },
  });
  assert.equal(summary.totalOrders, 0);
  assert.equal(summary.trend[0].total, 0);
  assert.deepEqual(summary.countries, []);
  assert.equal(summary.visitors, 0);
  assert.equal(summary.formCount, 0);
});

test('homepage cards and sales chart use the same period and sample input', () => {
  const endOfMonth = new Date('2026-03-31T04:00:00Z');
  const [day, week, month] = HOME_RANGES.map((range) =>
    dashboardWorkspace(range, { dataSource: 'sample' }, endOfMonth),
  );
  assert.ok(
    day.orders.orders > 0 &&
      day.orders.orders < week.orders.orders &&
      week.orders.orders < month.orders.orders,
  );
  for (const view of [day, week, month]) {
    const { orders, metrics, trend } = view;
    assert.equal(metrics.orders.current, orders.orders);
    assert.equal(metrics.sales.current, orders.cents);
    assert.equal(metrics.sales.previous, orders.previousCents);
    assert.equal(metrics.orders.previous, orders.previousOrders);
    assert.ok(orders.previousCents > 0 && orders.previousOrders > 0);
    assert.equal(trend.length, orders.window.length);
    assert.equal(
      orders.cents,
      trend.reduce((sum, point) => sum + point.value, 0),
    );
    assert.equal(
      orders.previousCents,
      trend.reduce((sum, point) => sum + point.previous, 0),
    );
    assert.equal(
      orders.orders,
      orders.channels.reduce((sum, row) => sum + row.orders, 0),
    );
    assert.deepEqual(
      orders.channels.map(({ channel }) => channel),
      ['Etsy', '亚马逊', '独立站'],
    );
    assert.ok(orders.channels.every(({ orders, cents }) => orders > 0 && cents > 0));
    assert.deepEqual(view.backlogs, day.backlogs);
  }
  assert.ok(week.metrics.inquiries.current > day.metrics.inquiries.current);
  assert.ok(month.metrics.newCustomers.current > week.metrics.newCustomers.current);
  for (const dataSource of ['empty', 'live']) {
    for (const range of HOME_RANGES) {
      assert.equal(dashboardWorkspace(range, { dataSource }, endOfMonth), null);
    }
  }
});

test('homepage module preferences preserve an intentionally empty layout and discard unknown ids', () => {
  assert.equal(dashboardModules.length, 14);
  assert.equal(defaultDashboardModules.length, 9);
  assert.deepEqual(normalizeDashboardModules(undefined), defaultDashboardModules);
  assert.deepEqual(normalizeDashboardModules([]), []);
  assert.deepEqual(normalizeDashboardModules(['rates', 'sales', 'rates', 'unknown', 'quotes']), [
    'sales',
    'rates',
  ]);
});
