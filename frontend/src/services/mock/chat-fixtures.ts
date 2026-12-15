import { chats } from '../demo-records.ts';

export interface ChatSeedEntry {
  id: string;
  from: string;
  name: string;
  body: string;
  time: string;
  topic: string;
  unread: boolean;
  folder?: string;
  channel?: string;
  status?: string;
  displayNumber?: number;
}

type AdditionalChatTuple = [
  id: string,
  from: string,
  name: string,
  body: string,
  time: string,
  topic: string,
  folder: string,
  unread: boolean,
];

type SocialChatTuple = [
  id: string,
  channel: string,
  from: string,
  name: string,
  body: string,
  status: string,
];

const additional: ChatSeedEntry[] = (
  [
  [
    'LT-003',
    '南枝设计',
    '想做 250 张方形烫金名片',
    '你好，想做一批方形名片。正面小标志用哑光金箔，背面联系方式印黑色。250 张可以做吗？',
    '14:22',
    '印刷报价',
    '接待中',
    true,
  ],
  [
    'LT-004',
    '访客 04',
    '在等手工纸样品',
    '上周看过你们的米白手工纸。想先对比一下 A6 和 5×7 英寸，可以先订样品吗？',
    '13:41',
    '纸张样品',
    '接待中',
    false,
  ],
  [
    'LT-005',
    '墨谷工作室',
    '新一版活版邀请函校样',
    '我们刚调整了邀请函上的日期。还没开印的话，能先一起核对新版校样吗？',
    '11:08',
    '校样确认',
    '接待中',
    true,
  ],
  [
    'LT-006',
    '访客 06',
    '澳洲订单的预计运送时间',
    '想先确认一下寄往墨尔本通常要多久。项目时间比较紧，暂时不考虑定制信封。',
    '10:32',
    '物流咨询',
    '接待中',
    false,
  ],
  [
    'LT-007',
    '白汐设计',
    '白色棉纸边缘工艺确认',
    '谢谢，这批维持素边，不加金箔边。报价已经确认，后续从邮件看校样。',
    '昨天',
    '工艺确认',
    '已结束',
    false,
  ],
] as AdditionalChatTuple[]
).map(([id, from, name, body, time, topic, folder, unread]) => ({
  id,
  from,
  name,
  body,
  time,
  topic,
  folder,
  unread,
}));
// 固定演示短号，不用数组位置生成，避免插入记录时改变旧号码。
const demoDisplayNumbers: Record<string, number> = {
  'LT-001': 438,
  'LT-IG-01': 439,
  'LT-FB-01': 440,
  'LT-WX-01': 441,
  'LT-002': 442,
  'LT-003': 443,
  'LT-004': 444,
  'LT-005': 445,
  'LT-006': 446,
  'LT-007': 447,
  'LT-IG-02': 448,
  'LT-FB-02': 449,
  'LT-WX-02': 450,
};

export const chatSeed: ChatSeedEntry[] = (
  [
    ...chats.map((x, i): ChatSeedEntry => ({ ...x, topic: i ? '婚礼邀请函' : '纸张咨询' })),
    ...additional,
    ...(
      [
        ['LT-IG-01', 'instagram', 'Lena Studio', '婚礼桌卡定制', '想了解一下带毛边的手工纸桌卡，能做 80 张吗？', 'open'],
        ['LT-IG-02', 'instagram', 'Maya', '确认烫金颜色', '收到色卡了，我确认好颜色之后再回复。', 'pending'],
        ['LT-FB-01', 'facebook', 'Oliver', '工作室名片报价', '我们想做一批棉纸名片，方便发一下报价吗？', 'open'],
        ['LT-FB-02', 'facebook', '样例账号', '营销推广', '这是一条用于测试垃圾信息分类的模拟消息。', 'spam'],
        ['LT-WX-01', 'wechat', '青禾设计', '邀请函改稿', '设计师下午会发新版 PDF，我们晚点再核对。', 'snoozed'],
        ['LT-WX-02', 'wechat', '小野工作室', '自取时间确认', '周五下午来拿样品，谢谢。', 'resolved'],
      ] as SocialChatTuple[]
    ).map(([id, channel, from, name, body, status]): ChatSeedEntry => ({
      id,
      channel,
      from,
      name,
      body,
      status,
      time: '昨天',
      topic: '模拟会话',
      unread: status === 'open',
    })),
  ] as ChatSeedEntry[]
).map((entry) => ({ ...entry, displayNumber: demoDisplayNumbers[entry.id] }));
