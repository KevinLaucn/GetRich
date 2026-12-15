import {
  dashboardChannels,
  dashboardFixtures,
  dashboardOrderFixtures,
  dashboardWorkspaceFixtures,
  dashboardDay,
  shiftDashboardDay,
} from './mock/dashboard-fixtures.js';
import { usesExampleData } from '../config/data-source.js';

export const HOME_RANGES = ['今天', '近 7 天', '本月'];
export const HOME_CHANNELS = ['总览', ...dashboardChannels];
export { dashboardFixtures };

export function dashboardWindow(range, now = new Date()) {
  const end = dashboardDay(now);
  const start =
    range === '今天' ? end : range === '本月' ? end.slice(0, 8) + '01' : shiftDashboardDay(end, -6);
  const length = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
  return {
    start,
    end,
    length,
    previousStart: shiftDashboardDay(start, -length),
    previousEnd: shiftDashboardDay(start, -1),
  };
}
const inRange = (date, start, end) => date >= start && date <= end;
const usdCurrency = 'USD';

function usdTotals(sales, start, end) {
  const totals = new Map();
  for (const order of sales) {
    if (order.currency !== usdCurrency || !inRange(order.date, start, end)) continue;
    const channel = totals.get(order.channel) ?? { cents: 0, count: 0 };
    channel.cents += Math.round(order.amount * 100);
    channel.count += 1;
    totals.set(order.channel, channel);
  }
  return totals;
}

export function dashboardUsdOrders(
  range = '近 7 天',
  { now = new Date(), fixtures = dashboardFixtures(now) } = {},
) {
  const window = dashboardWindow(range, now);
  const current = usdTotals(fixtures.sales, window.start, window.end);
  const previous = usdTotals(fixtures.sales, window.previousStart, window.previousEnd);
  const channels = dashboardChannels.map((channel) => ({
    channel,
    cents: current.get(channel)?.cents ?? 0,
    orders: current.get(channel)?.count ?? 0,
    previousCents: previous.get(channel)?.cents ?? 0,
    previousOrders: previous.get(channel)?.count ?? 0,
  }));
  const totals = channels.reduce(
    (total, row) => ({
      cents: total.cents + row.cents,
      orders: total.orders + row.orders,
      previousCents: total.previousCents + row.previousCents,
      previousOrders: total.previousOrders + row.previousOrders,
    }),
    { cents: 0, orders: 0, previousCents: 0, previousOrders: 0 },
  );
  return { window, channels, ...totals };
}

export function formatDashboardMoney(value, currency) {
  return `${currency} ${new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
}
export function dashboardSummary(
  range = '近 7 天',
  { now = new Date(), fixtures = dashboardFixtures(now) } = {},
) {
  const window = dashboardWindow(range, now);
  const selected = fixtures.sales.filter((item) => inRange(item.date, window.start, window.end));
  const previous = fixtures.sales.filter((item) =>
    inRange(item.date, window.previousStart, window.previousEnd),
  );
  const channels = dashboardChannels.map((channel) => {
    const rows = selected.filter((item) => item.channel === channel);
    const revenue = rows.reduce(
      (totals, item) => ({
        ...totals,
        [item.currency]: (totals[item.currency] ?? 0) + item.amount,
      }),
      {},
    );
    return {
      channel,
      orders: rows.length,
      revenue,
      delta: rows.length - previous.filter((item) => item.channel === channel).length,
    };
  });
  const trend = Array.from({ length: window.length }, (_, index) => {
    const date = shiftDashboardDay(window.start, index);
    const daily = selected.filter((item) => item.date === date);
    return {
      date,
      label: date.slice(5).replace('-', '/'),
      total: daily.length,
      ...Object.fromEntries(
        dashboardChannels.map((channel) => [
          channel,
          daily.filter((item) => item.channel === channel).length,
        ]),
      ),
    };
  });
  const products = Object.fromEntries(
    HOME_CHANNELS.map((channel) => {
      const rows =
        channel === '总览' ? selected : selected.filter((item) => item.channel === channel);
      const totals = new Map();
      rows.forEach((item) => {
        const current = totals.get(item.product) ?? { name: item.product, orders: 0, quantity: 0 };
        totals.set(item.product, {
          ...current,
          orders: current.orders + 1,
          quantity: current.quantity + item.quantity,
        });
      });
      return [
        channel,
        [...totals.values()]
          .sort(
            (a, b) =>
              b.quantity - a.quantity || b.orders - a.orders || a.name.localeCompare(b.name),
          )
          .slice(0, 5),
      ];
    }),
  );
  const countries = new Map();
  selected.forEach((item) => countries.set(item.country, (countries.get(item.country) ?? 0) + 1));
  const countryRanking = [...countries]
    .map(([name, orders]) => ({
      name,
      orders,
      share: selected.length ? (orders / selected.length) * 100 : 0,
    }))
    .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name))
    .slice(0, 5);
  const forms = fixtures.forms
    .filter((item) => inRange(item.date, window.start, window.end))
    .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  // Current backlog is deliberately NOT date-filtered. Unread is not a reply status.
  const communicationGroups = [
    {
      label: '待我回复',
      channel: '邮件',
      route: 'mail',
      items: fixtures.communications.filter(
        (item) => item.channel === '邮件' && item.status === '待我回复',
      ),
    },
    {
      label: '已报价、等客户回复',
      channel: '邮件',
      route: 'mail',
      items: fixtures.communications.filter(
        (item) => item.channel === '邮件' && item.status === '已报价、等客户回复',
      ),
    },
    {
      label: '今日新会话',
      channel: '在线聊天',
      route: 'chat',
      items: fixtures.communications.filter(
        (item) => item.channel === '在线聊天' && item.date === dashboardDay(now),
      ),
    },
    {
      label: '待回复',
      channel: '在线聊天',
      route: 'chat',
      items: fixtures.communications.filter(
        (item) => item.channel === '在线聊天' && item.status === '待回复',
      ),
    },
  ];
  return {
    window,
    channels,
    trend,
    products,
    countries: countryRanking,
    totalOrders: selected.length,
    visitors: fixtures.traffic
      .filter((item) => inRange(item.date, window.start, window.end))
      .reduce((sum, item) => sum + item.visitors, 0),
    formCount: forms.length,
    latestForms: forms.slice(0, 3),
    communicationGroups,
  };
}

export function dashboardWorkspace(range, profile, now = new Date()) {
  if (!usesExampleData(profile)) return null;
  const fixtures = dashboardOrderFixtures(now);
  const orders = dashboardUsdOrders(range, { now, fixtures });
  const { start, end, previousStart, previousEnd, length } = orders.window;
  const { forms, customerCreated, tasks, sections } = dashboardWorkspaceFixtures(now);
  const countIn = (rows, from, to) =>
    rows.reduce((total, row) => total + (inRange(row.date, from, to) ? (row.count ?? 1) : 0), 0);
  const periodCount = (rows) => ({
    current: countIn(rows, start, end),
    previous: countIn(rows, previousStart, previousEnd),
  });
  const centsForDay = (date) =>
    [...usdTotals(fixtures.sales, date, date).values()].reduce((sum, row) => sum + row.cents, 0);
  const trend = Array.from({ length }, (_, index) => {
    const date = shiftDashboardDay(start, index);
    return {
      date,
      label: date.slice(5).replace('-', '/'),
      value: centsForDay(date),
      previous: centsForDay(shiftDashboardDay(previousStart, index)),
    };
  });
  return {
    orders,
    trend,
    tasks,
    sections,
    backlogs: {
      quotes: sections.quotes.slice(0, 2).reduce((total, [, value]) => total + value, 0),
      messages: sections.messages.reduce((total, [, value]) => total + value, 0),
      customers: sections.customers.reduce((total, [, value]) => total + value, 0),
    },
    metrics: {
      sales: { current: orders.cents, previous: orders.previousCents },
      orders: { current: orders.orders, previous: orders.previousOrders },
      inquiries: periodCount(forms),
      newCustomers: periodCount(customerCreated),
    },
  };
}
