export const orderSources = {
  Etsy: { key: 'etsy', fill: 'var(--color-order-source-etsy)' },
  亚马逊: { key: 'amazon', fill: 'var(--color-order-source-amazon)' },
  独立站: { key: 'store', fill: 'var(--color-order-source-store)' },
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const percent = new Intl.NumberFormat('zh-CN', {
  style: 'percent',
  maximumFractionDigits: 1,
});

export const formatUsd = (cents) => usd.format(cents / 100);
export const formatShare = (value) => percent.format(value);
