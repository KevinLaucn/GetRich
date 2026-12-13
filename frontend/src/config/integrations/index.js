import etsy from './providers/etsy.js';
import amazon from './providers/amazon.js';
import nylas from './providers/nylas.js';
import siteAnalytics from './providers/site-analytics.js';
import fedex from './providers/fedex.js';
import ups from './providers/ups.js';

// One descriptor per provider. Registration controls the catalog order.
export const integrationProviders = [etsy, amazon, nylas, siteAnalytics, fedex, ups];

export const integrationCategories = [
  { id: 'all', label: '全部' },
  { id: 'mail', label: '邮箱连接' },
  { id: 'commerce', label: '电商' },
  { id: 'shipping', label: '物流' },
  { id: 'website', label: '独立站' },
];

const byId = new Map(integrationProviders.map((provider) => [provider.id, provider]));

export const getIntegrationSetup = (id) => byId.get(id)?.setup ?? null;

export const integrationAuthLabels = { key: '应用凭据', oauth: 'OAuth 授权', pending: '待配置' };
