export const chatChannelNames = {
  web: '实时聊天',
  instagram: 'Instagram',
  facebook: 'Facebook',
  whatsapp: 'WhatsApp',
  wechat: '微信',
} as const;

export type ChatChannelKey = keyof typeof chatChannelNames;
export type ChatChannelTab = '全部渠道' | (typeof chatChannelNames)[ChatChannelKey];

export function chatTabsForConnectedChannels(channels: readonly string[]): ChatChannelTab[] {
  const connected = new Set(channels);
  return [
    '全部渠道',
    ...(Object.keys(chatChannelNames) as ChatChannelKey[])
      .filter((key) => connected.has(key))
      .map((key) => chatChannelNames[key]),
  ];
}
export const chatChannelForTab = (label: string): ChatChannelKey | 'all' =>
  (Object.keys(chatChannelNames) as ChatChannelKey[]).find(
    (key) => chatChannelNames[key] === label,
  ) ?? 'all';
