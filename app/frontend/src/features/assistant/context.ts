export interface AssistantContextInfo {
  title: string;
  intro: string;
  suggestions: string[];
}

const contexts: Record<string, [string, string, string[]]> = {
  home: [
    '今天的运营重点',
    '先看经营数据，再处理客户消息与独立站询价。',
    ['汇总近 7 天经营数据', '查看客户跟进情况', '还有哪些询价待回复？'],
  ],
  quotes: [
    '询价与报价',
    '整理报价条件和待跟进的客户。',
    ['还有哪些询价待回复？', '哪些校样需要确认？', '查看今天的订单情况'],
  ],
  contacts: [
    '客户',
    '把客户、渠道和项目备注放在一起。',
    ['查看客户跟进情况', '还有哪些询价待回复？', '今天哪些订单要发货？'],
  ],
  mail: [
    '邮件中心',
    '先看需要回复的询价，再核对订单与校样。',
    ['还有哪些询价待回复？', '哪些校样需要确认？', '今天哪些订单要发货？'],
  ],
  chat: [
    '网站消息',
    '结合客户询价与订单记录准备回复。',
    ['还有哪些询价待回复？', '查看客户跟进情况', '哪些库存需要补货？'],
  ],
  settings: [
    '设置',
    '当前使用本地演示数据，可以先了解工作台。',
    ['今天有哪些运营重点？', '查看客户跟进情况', '还有哪些询价待回复？'],
  ],
};
export function assistantContext(route: string): AssistantContextInfo {
  const [title, intro, suggestions] = contexts[route] ?? contexts.home;
  return { title, intro, suggestions };
}
