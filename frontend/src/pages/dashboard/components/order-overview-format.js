export const orderSources = {
  Etsy: { key: 'etsy' },
  亚马逊: { key: 'amazon' },
  独立站: { key: 'store' },
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const percent = new Intl.NumberFormat('zh-CN', {
  style: 'percent',
  maximumFractionDigits: 1,
});

export const formatUsd = (cents) => usd.format(cents / 100);
export const formatShare = (value) => percent.format(value);

export function formatSnapshotAge(updatedAt, now) {
  const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000);
  if (minutes < 1) return '刚刚更新';
  if (minutes < 60) return `${minutes} 分钟前更新`;
  if (minutes < 1_440) return `${Math.floor(minutes / 60)} 小时前更新`;
  return `${Math.floor(minutes / 1_440)} 天前更新`;
}
