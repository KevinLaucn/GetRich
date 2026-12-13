// Deterministic local examples only. No platform, analytics or mailbox connection.
export const dashboardChannels = ['Etsy', '亚马逊', '独立站'];
const countries = ['美国', '英国', '澳大利亚', '加拿大', '德国', '法国'];
const DAY = 86400000;
export const dashboardDay = (now) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
export const shiftDashboardDay = (day, delta) =>
  new Date(Date.parse(day + 'T00:00:00Z') + delta * DAY).toISOString().slice(0, 10);

export function dashboardFixtures(now = new Date()) {
  const today = dashboardDay(now);
  const forms = [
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
  ].map(([customer, product, ago, time, quantity, spec, note, files], index) => ({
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
  const communications = [
    ['Maya Chen', '方形名片报价', '邮件', '待我回复', 0],
    ['Cedar House', '邀请函数量调整', '邮件', '待我回复', 8],
    ['North Pier', '纸张规格确认', '邮件', '待我回复', 35],
    ['Olive & Oak', '邀请函报价已发送', '邮件', '已报价、等客户回复', 4],
    ['Harbor Florals', '吊牌报价已发送', '邮件', '已报价、等客户回复', 19],
    ['南枝设计', '方形名片咨询', '在线聊天', '待回复', 0],
    ['墨谷工作室', '新版邀请函咨询', '在线聊天', '待回复', 6],
    ['访客 06', '运送时间咨询', '在线聊天', '已回复', 0],
  ].map(([customer, name, channel, status, ago], index) => ({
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
