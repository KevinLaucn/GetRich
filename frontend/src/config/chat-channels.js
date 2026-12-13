export const chatChannelNames = {
  web: '实时聊天',
  instagram: 'Instagram',
  facebook: 'Facebook',
  wechat: '微信',
};

export const chatChannelTabs = ['全部渠道', ...Object.values(chatChannelNames)];
export const chatChannelForTab = (label) =>
  Object.keys(chatChannelNames).find((key) => chatChannelNames[key] === label) ?? 'all';
