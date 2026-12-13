export const fmt = (n) => n.toLocaleString('zh-CN');

export const usd = (n) =>
  'US$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
