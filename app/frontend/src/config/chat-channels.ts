export const chatChannelNames = {
  web: '实时聊天',
  instagram: 'Instagram',
  facebook: 'Facebook',
  wechat: '微信',
} as const;

export type ChatChannelKey = keyof typeof chatChannelNames;
export type ChatChannelTab = '全部渠道' | (typeof chatChannelNames)[ChatChannelKey];

export const chatChannelTabs: ChatChannelTab[] = ['全部渠道', ...Object.values(chatChannelNames)];
export const chatChannelForTab = (label: string): ChatChannelKey | 'all' =>
  (Object.keys(chatChannelNames) as ChatChannelKey[]).find(
    (key) => chatChannelNames[key] === label,
  ) ?? 'all';
