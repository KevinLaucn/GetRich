import { frankfurterProvider } from './frankfurter.ts';

// Settings visibility only. Existing inboxes remain bound to their original provider.
export const showZernioSettings = import.meta.env?.VITE_GETRICH_ZERNIO_SETTINGS === '1';

export type IntegrationProviderCategory = 'ai' | 'tools' | 'social' | 'commerce' | 'shipping';
export type IntegrationCategory = 'all' | IntegrationProviderCategory;

export interface IntegrationCapabilitiesMeta {
  canConfigure: boolean;
  canToggle: boolean;
  canAuthorize: boolean;
  canSync: boolean;
  canWebhook: boolean;
  canHealthCheck: boolean;
}

export interface IntegrationProvider {
  id: string;
  category: IntegrationProviderCategory;
  name: string;
  purpose: string;
  homepage?: string;
  implemented?: boolean;
  capabilities?: IntegrationCapabilitiesMeta;
}

export interface IntegrationCategoryOption {
  id: IntegrationCategory;
  label: string;
}

// 目录声明只描述服务，不代表已授权或已连通。接入边界见 docs/contracts/integrations.md。
const openaiCodex: IntegrationProvider = {
  id: 'openai-codex',
  category: 'ai',
  name: 'OpenAI Codex',
  purpose: '通过官方 OpenAI Codex 与 ChatGPT 订阅授权提供业务 AI 对话与流式回复。',
  implemented: true,
};

const customAiApi: IntegrationProvider = {
  id: 'custom-ai-api',
  category: 'ai',
  name: '自定义 API',
  purpose: '通过自定义 API 地址与密钥接入外部服务。',
};

const googleTranslate: IntegrationProvider = {
  id: 'google-translate',
  category: 'tools',
  name: 'Google Translate',
  purpose: 'Google Cloud Translation 标准文本翻译，支持邮件翻译与聊天手动翻译。',
  homepage: 'https://cloud.google.com/translate',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const vaultwarden: IntegrationProvider = {
  id: 'vaultwarden',
  category: 'tools',
  name: 'Vaultwarden',
  purpose: '兼容 Bitwarden 客户端协议的 Rust 服务端',
  homepage: 'https://github.com/dani-garcia/vaultwarden',
  implemented: true,
  capabilities: {
    canConfigure: true, canToggle: true, canAuthorize: false,
    canSync: false, canWebhook: false, canHealthCheck: true,
  },
};

const wechatBot: IntegrationProvider = {
  id: 'wechat-bot',
  category: 'social',
  name: '微信 Bot',
  purpose: '扫码绑定个人微信，通过微信 ClawBot 向搞钱办发送指令。',
  homepage: 'https://github.com/Tencent/openclaw-weixin',
  implemented: true,
  capabilities: {
    canConfigure: true, canToggle: true, canAuthorize: true,
    canSync: false, canWebhook: false, canHealthCheck: false,
  },
};

const medusa: IntegrationProvider = {
  id: 'medusa',
  category: 'commerce',
  name: 'Medusa',
  purpose: '使用 v2 Admin Secret API Key 与受控服务地址只读连接独立站后台。',
  homepage: 'https://medusajs.com',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const etsy: IntegrationProvider = {
  id: 'etsy',
  category: 'commerce',
  name: 'Etsy',
  purpose: '通过官方 OAuth 2.0 PKCE 授权连接 Etsy 店铺。',
  homepage: 'https://www.etsy.com/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: true,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const amazonSpApi: IntegrationProvider = {
  id: 'amazon-sp-api',
  category: 'commerce',
  name: 'Amazon SP-API',
  purpose: '通过 LWA 凭据与区域端点只读验证 Amazon 卖家市场连接。',
  homepage: 'https://developer-docs.amazon.com/sp-api/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const amazonAds: IntegrationProvider = {
  id: 'amazon-ads',
  category: 'commerce',
  name: 'Amazon Ads',
  purpose: '独立 LWA 授权与区域 API，读取并选定可见广告账户 Profile。',
  homepage: 'https://advertising.amazon.com/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: true,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const siteAnalytics: IntegrationProvider = {
  id: 'site-analytics',
  category: 'social',
  name: '独立站访客统计',
  purpose: '独立站访客流量、来源与转化数据分析。',
};

const fedex: IntegrationProvider = {
  id: 'fedex',
  category: 'shipping',
  name: 'FedEx',
  purpose: 'FedEx OAuth 与 Rate and Transit Times 运费及交期试算。',
  homepage: 'https://developer.fedex.com/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const ups: IntegrationProvider = {
  id: 'ups',
  category: 'shipping',
  name: 'UPS',
  purpose: 'UPS OAuth 与 Rating Shop 多服务运费及协议价试算。',
  homepage: 'https://developer.ups.com/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const yuntu: IntegrationProvider = {
  id: 'yuntu',
  category: 'shipping',
  name: '云途 (YunTu)',
  purpose: '云途跨境小包专线 OAuth 与运费试算（独立于燕文）。',
  homepage: 'https://open.yunexpress.cn/',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: false,
    canSync: false,
    canWebhook: false,
    canHealthCheck: true,
  },
};

const gmail: IntegrationProvider = {
  id: 'gmail',
  category: 'social',
  name: 'Gmail',
  purpose: '通过 Google Cloud OAuth 2.0 与 Gmail 官方 API 收发邮件、Pub/Sub 推送与增量同步。',
  homepage: 'https://developers.google.com/workspace/gmail/api',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: true,
    canSync: true,
    canWebhook: true,
    canHealthCheck: true,
  },
};

const zernio: IntegrationProvider = {
  id: 'zernio',
  category: 'social',
  name: 'Zernio',
  purpose: '统一社交媒体 API，支持发布、消息与分析。',
  homepage: 'https://zernio.com',
  implemented: true,
  capabilities: {
    canConfigure: true,
    canToggle: true,
    canAuthorize: true,
    canSync: false,
    canWebhook: true,
    canHealthCheck: true,
  },
};

export const integrationProviders: IntegrationProvider[] = [
  etsy,
  amazonSpApi,
  amazonAds,
  medusa,
  siteAnalytics,
  fedex,
  ups,
  yuntu,
  gmail,
  zernio,
  wechatBot,
  openaiCodex,
  customAiApi,
  googleTranslate,
  vaultwarden,
  frankfurterProvider,
];

export const integrationCategories: IntegrationCategoryOption[] = [
  { id: 'all', label: '全部' },
  { id: 'commerce', label: '电商' },
  { id: 'shipping', label: '物流' },
  { id: 'social', label: '通信跟社媒' },
  { id: 'ai', label: 'AI' },
  { id: 'tools', label: '工具' },
];

export function integrationCategoryFromLocation(
  section?: string | null,
  search = '',
): IntegrationCategory {
  if (section === 'shipping') return 'shipping';
  const category = new URLSearchParams(search).get('category');
  return integrationCategories.find(({ id }) => category === id)?.id ?? 'all';
}

export function listIntegrationCatalog(
  category: IntegrationCategory | string = 'all',
): IntegrationProvider[] {
  return integrationProviders
    .filter((app) => category === 'all' || app.category === category)
    .map((app) => ({
      ...app,
      implemented: app.implemented === true || app.id === 'frankfurter',
    }));
}
