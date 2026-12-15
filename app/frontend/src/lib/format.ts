export const fmt = (n: number): string => n.toLocaleString('zh-CN');

export const usd = (n: number | string): string =>
  'US$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
