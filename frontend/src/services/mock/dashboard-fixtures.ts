export interface DashboardSaleFixture {
  date: string;
  channel: string;
  currency: string;
  amount: number;
}

export interface DashboardFormFixture {
  id: string;
  kind: 'website-inquiry';
  name: string;
  customer: string;
  quantity: number;
  spec: string;
  note: string;
  files: string[];
  date: string;
  time: string;
  contact: string;
  country: string;
  channel: string;
  status: string;
}

export interface DashboardCommunicationFixture {
  id: string;
  customer: string;
  name: string;
  channel: string;
  status: string;
  date: string;
  contact: string;
  note: string;
}

export interface DashboardTrafficFixture {
  date: string;
  visitors: number;
}

export interface DashboardFixtureDataset {
  sales: DashboardSaleFixture[];
  traffic: DashboardTrafficFixture[];
  forms: DashboardFormFixture[];
  communications: DashboardCommunicationFixture[];
}

export interface DashboardWorkspaceTask {
  title: string;
  due: string;
  offset: number;
}

export interface DashboardWorkspaceFixtures {
  customerCreated: Array<{ date: string; count: number }>;
  forms: DashboardFormFixture[];
  tasks: DashboardWorkspaceTask[];
  sections: {
    quotes: Array<[string, number]>;
    messages: Array<[string, number]>;
    customers: Array<[string, number]>;
    inventory: Array<[string, string]>;
    rates: Array<[string, string]>;
    traffic: Array<[string, number]>;
    products: Array<[string, number]>;
    integrations: Array<[string, string]>;
  };
}

type FormFixtureTuple = [
  customer: string,
  product: string,
  ago: number,
  time: string,
  quantity: number,
  spec: string,
  note: string,
  files: string[],
];

type CommunicationFixtureTuple = [
  customer: string,
  name: string,
  channel: string,
  status: string,
  ago: number,
];

// Deterministic local examples only. No platform, analytics or mailbox connection.
export const dashboardChannels: readonly string[] = ['Etsy', '亚马逊', '独立站'];
const countries: readonly string[] = ['美国', '英国', '澳大利亚', '加拿大', '德国', '法国'];
const DAY = 86400000;
export const dashboardDay = (now: Date | number): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
export const shiftDashboardDay = (day: string, delta: number): string =>
  new Date(Date.parse(day + 'T00:00:00Z') + delta * DAY).toISOString().slice(0, 10);

// Cover the longest month-to-date window and its preceding comparison period.
export function dashboardOrderFixtures(now: Date = new Date()): { sales: DashboardSaleFixture[] } {
  const today = dashboardDay(now);
  const sales = Array.from({ length: 62 }, (_, daysAgo) => {
    const date = shiftDashboardDay(today, -daysAgo);
    return dashboardChannels.flatMap((channel, channelIndex) => {
      const orderCount = ((daysAgo + channelIndex) % 4) + (channelIndex === 0 ? 2 : 1);
      return Array.from({ length: orderCount }, (_, index) => ({
        date,
        channel,
        currency: 'USD',
        amount: (2_450 + channelIndex * 1_750 + ((daysAgo * 391 + index * 674) % 4_500)) / 100,
      }));
    });
  }).flat();
  return { sales };
}

export function dashboardFixtures(now: Date = new Date()): DashboardFixtureDataset {
  const today = dashboardDay(now);
  const forms: DashboardFormFixture[] = (
    [
    [
      '陈晓',
      '棉纸烫金名片',
      0,
      '14:20',
      250,
      '90 × 50mm，600g 白色棉纸，单面哑金',
      '希望两周内收到，先确认数码稿。',
      ['logo-artwork.pdf'],
    ],
    [
      'Olive & Oak',
      '婚礼邀请函',
      0,
      '11:05',
      120,
      '5 × 7 英寸，象牙白棉纸，活版印刷',
      '请分别报价素边与手工毛边。',
      ['invitation-design.pdf', 'reference.jpg'],
    ],
    ['林予', '品牌感谢卡', 0, '09:18', 500, 'A6，双面彩印，圆角', '请说明邮寄至加拿大的时效。', []],
    [
      'Maya Chen',
      '定制信封',
      2,
      '16:40',
      200,
      'C6，米白，信封内衬',
      '需要与已有邀请函搭配。',
      ['envelope-reference.jpg'],
    ],
    ['南枝设计', '棉纸烫金名片', 5, '10:30', 100, '方形 60 × 60mm，素边', '先做小批量。', []],
    ['Emma Studio', '手工纸套装', 10, '15:00', 80, 'A5，混合纸色', '请提供可选纸色清单。', []],
    [
      '白汐设计',
      '活版邀请函',
      35,
      '12:10',
      150,
      '5 × 7 英寸，单色活版',
      '需要询问纸张选项。',
      ['design.pdf'],
    ],
  ] as FormFixtureTuple[]
  ).map(([customer, product, ago, time, quantity, spec, note, files], index) => ({
    id: `FORM-${String(index + 1).padStart(3, '0')}`,
    kind: 'website-inquiry',
    name: product,
    customer,
    quantity,
    spec,
    note,
    files,
    date: shiftDashboardDay(today, -ago),
    time,
    contact: `inquiry${index + 1}@customer.example`,
    country: countries[index % countries.length],
    channel: '独立站表单',
    status: '新提交',
  }));
  const communications: DashboardCommunicationFixture[] = (
    [
      ['Maya Chen', '方形名片报价', '邮件', '待我回复', 0],
      ['Cedar House', '邀请函数量调整', '邮件', '待我回复', 8],
      ['North Pier', '纸张规格确认', '邮件', '待我回复', 35],
      ['Olive & Oak', '邀请函报价已发送', '邮件', '已报价、等客户回复', 4],
      ['Harbor Florals', '吊牌报价已发送', '邮件', '已报价、等客户回复', 19],
      ['南枝设计', '方形名片咨询', '在线聊天', '待回复', 0],
      ['墨谷工作室', '新版邀请函咨询', '在线聊天', '待回复', 6],
      ['访客 06', '运送时间咨询', '在线聊天', '已回复', 0],
    ] as CommunicationFixtureTuple[]
  ).map(([customer, name, channel, status, ago], index) => ({
    id: `COMM-${index + 1}`,
    customer,
    name,
    channel,
    status,
    date: shiftDashboardDay(today, -ago),
    contact: '保留原沟通渠道',
    note: '本地沟通状态样例，未连接真实邮箱或聊天服务。',
  }));
  return { sales: [], traffic: [], forms, communications };
}

// Additional homepage examples. Never used by the real-data adapters.
export function dashboardWorkspaceFixtures(now: Date = new Date()): DashboardWorkspaceFixtures {
  const today = dashboardDay(now);
  const date = (offset: number): string => shiftDashboardDay(today, offset);
  const customerCreated = Array.from({ length: 62 }, (_, ago) => ({
    date: date(-ago),
    count: (ago * 7 + 2) % 5,
  }));
  const { forms } = dashboardFixtures(now);
  return {
    customerCreated,
    forms,
    tasks: (
      [
        ['回复定制印刷询价', 0],
        ['确认 500 件生产订单', 0],
        ['跟进已发送的报价', 1],
        ['检查 FedEx 物流状态', 4],
        ['整理下周生产排期', 5],
        ['核对纸张库存', 6],
      ] as Array<[string, number]>
    ).map(([title, offset]) => ({ title, due: date(offset), offset })),
    sections: {
      quotes: [
        ['待报价', 5],
        ['跟进中', 7],
        ['本周已成交', 9],
      ],
      messages: [
        ['邮件', 4],
        ['网站聊天', 2],
        ['Instagram', 1],
        ['WhatsApp', 1],
      ],
      customers: [
        ['潜在客户', 786],
        ['老客户', 500],
      ],
      inventory: [
        ['400 g 白色手工纸', '剩余 6 包'],
        ['C6 米白信封', '剩余 12 个'],
      ],
      rates: [
        ['USD / CNY', '7.12'],
        ['EUR / CNY', '7.83'],
        ['GBP / CNY', '9.26'],
      ],
      traffic: [
        ['独立站访客', 842],
        ['浏览次数', 1426],
        ['独立站表单', forms.length],
      ],
      products: [
        ['手工纸套装', 18],
        ['烫金名片', 12],
        ['活版邀请函', 9],
      ],
      integrations: [
        ['邮件', '已连接'],
        ['订单渠道', '待接入'],
        ['物流', '待接入'],
      ],
    },
  };
}
