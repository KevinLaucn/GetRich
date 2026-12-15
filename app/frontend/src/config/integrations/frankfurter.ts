export interface FrankfurterBaseCurrencyOption {
  code: string;
  label: string;
}

export interface FrankfurterAssetItem {
  code: string;
  name: string;
}

export interface FrankfurterAssetGroup {
  id: 'fiat' | 'metals' | 'crypto';
  label: string;
  items: FrankfurterAssetItem[];
}

export interface FrankfurterDefaultConfig {
  enabled: boolean;
  baseCurrency: string;
  enabledAssets: string[];
}

export interface FrankfurterOptions {
  defaultConfig: FrankfurterDefaultConfig;
  baseCurrencies: FrankfurterBaseCurrencyOption[];
  assetGroups: FrankfurterAssetGroup[];
}

export interface FrankfurterDefinition {
  id: 'frankfurter';
  category: 'tools';
  name: string;
  purpose: string;
  homepage: string;
  options: FrankfurterOptions;
}

const frankfurter: FrankfurterDefinition = {
  id: 'frankfurter',
  category: 'tools',
  name: 'Frankfurter',
  purpose: '公开参考汇率，覆盖货币、贵金属与加密资产。',
  homepage: 'https://frankfurter.dev/',
  options: {
    defaultConfig: {
      enabled: false,
      baseCurrency: 'CNY',
      enabledAssets: ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'XAU'],
    },
    baseCurrencies: [
      { code: 'CNY', label: 'CNY — 人民币' },
      { code: 'USD', label: 'USD — 美元' },
      { code: 'EUR', label: 'EUR — 欧元' },
      { code: 'GBP', label: 'GBP — 英镑' },
      { code: 'JPY', label: 'JPY — 日元' },
      { code: 'HKD', label: 'HKD — 港币' },
    ],
    assetGroups: [
      {
        id: 'fiat',
        label: '法定货币',
        items: [
          { code: 'USD', name: '美元' },
          { code: 'EUR', name: '欧元' },
          { code: 'GBP', name: '英镑' },
          { code: 'JPY', name: '日元' },
          { code: 'CAD', name: '加元' },
          { code: 'AUD', name: '澳元' },
          { code: 'HKD', name: '港币' },
          { code: 'SGD', name: '新加坡元' },
          { code: 'CHF', name: '瑞士法郎' },
        ],
      },
      {
        id: 'metals',
        label: '贵金属',
        items: [
          { code: 'XAU', name: '黄金' },
          { code: 'XAG', name: '白银' },
          { code: 'XPT', name: '铂金' },
          { code: 'XPD', name: '钯金' },
        ],
      },
      {
        id: 'crypto',
        label: '加密资产',
        items: [
          { code: 'BTC', name: '比特币' },
          { code: 'ETH', name: '以太坊' },
          { code: 'SOL', name: 'Solana' },
          { code: 'XRP', name: '瑞波币' },
          { code: 'USDT', name: '泰达币' },
          { code: 'USDC', name: 'USD Coin' },
        ],
      },
    ],
  },
};

export const { options: frankfurterOptions, ...frankfurterProvider } = frankfurter;
