export interface DemoQuote {
  id: string;
  name: string;
  customer: string;
  channel: string;
  status: string;
  note: string;
  due: string;
}

export interface DemoPerson {
  id: string;
  name: string;
  channel: string;
  contact: string;
  status: string;
  note: string;
}

export interface DemoChat {
  id: string;
  name: string;
  from: string;
  time: string;
  folder: string;
  unread: boolean;
  body: string;
}

export const quotes: DemoQuote[] = [
  {
    id: 'BJ-0128',
    name: '方形烫金名片',
    customer: '白汐设计',
    channel: '独立站',
    status: '待报价',
    note: '250 张或 500 张，想对比素边与小口箔押。',
    due: '今天 15:20',
  },
  {
    id: 'BJ-0127',
    name: '活版婚礼邀请函',
    customer: '橙木婚礼',
    channel: '邮件',
    status: '等设计稿',
    note: '180 套，米白手工纸；客户将提供矢量文件。',
    due: '今天 11:35',
  },
  {
    id: 'BJ-0126',
    name: '黑卡哑光铜箔',
    customer: '远山建筑',
    channel: '独立站',
    status: '已报价',
    note: '两版各 100 张，按版本单独确认数量。',
    due: '昨天 16:10',
  },
];
export const people: DemoPerson[] = [
  {
    id: 'KH-001',
    name: '白汐设计',
    channel: '独立站',
    contact: 'studio@white-tide.example',
    status: '潜在客户',
    note: '近期咨询方形烫金名片，倾向先看数码稿。',
  },
  {
    id: 'KH-002',
    name: '山岚设计事务所',
    channel: 'Etsy',
    contact: '保留平台会话',
    status: '老客户',
    note: '印刷偏好：哑光箔、素边、未经涂布的棉纸。',
  },
  {
    id: 'KH-003',
    name: '橙木婚礼',
    channel: '邮件',
    contact: 'hello@orange-wood.example',
    status: '跟进中',
    note: '近期项目是活版邀请函；需确认稿件版本。',
  },
];
export const chats: DemoChat[] = [
  {
    id: 'LT-001',
    name: '手工纸是否适合活版印刷？',
    from: '独立站访客 01',
    time: '16:05',
    folder: '接待中',
    unread: true,
    body: '您好，请问 400 克白色手工纸可以用于活版印刷吗？我们想先订一套测试。',
  },
  {
    id: 'LT-002',
    name: '婚礼请柬可以寄往海外吗？',
    from: '独立站访客 02',
    time: '昨天',
    folder: '已结束',
    unread: false,
    body: '您好，我人在海外。你们可以制作带信封的 100 套邀请函吗？',
  },
];
