import type { ShippingQuoteOption, ShippingRateQuoteResponse } from '@/generated/api/types.gen';

export type RateSort = 'price' | 'transit' | 'carrier';
export type QuoteRow = ShippingQuoteOption & {
  id: string;
  billedWeight?: string | number | null;
  billedWeightUnit?: string | null;
};

function numeric(value: string | number | null | undefined): number | null {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function localShipDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function formatQuotePrice(
  amount: string | null | undefined,
  currency: string | null | undefined,
): string {
  if (numeric(amount) === null) return '—';
  return currency ? `${amount} ${currency}` : `${amount}（币种未提供）`;
}

export function shippingQuoteError(error: unknown): string {
  const detail = error && typeof error === 'object' ? (error as { status?: number; code?: string }) : {};
  if (detail.status === 429) return '运费查询繁忙，请稍后重试。';
  if (detail.code === 'shipping_tool_origin_unavailable') return '发货地不符合当前物流服务要求，请检查功能管理中的发货地址。';
  if (detail.code === 'shipping_tool_unavailable') return '运费查询已停用或物流服务不可用，请检查功能管理。';
  if (detail.status === 400) return '查询条件不符合要求，请检查地址、发货日期和包裹信息。';
  if (detail.status === 401 || detail.status === 403) return '当前账号无权进行运费查询，请重新登录或检查权限。';
  return '暂时无法查询运费，请稍后重试。';
}

export function quoteRows(
  response: ShippingRateQuoteResponse | null,
  provider: string,
  sort: RateSort,
): QuoteRow[] {
  const rows = (response?.carriers ?? []).flatMap((carrier) =>
    carrier.success && (provider === 'all' || provider === carrier.providerId)
      ? carrier.quotes.map((quote, index) => ({ ...quote, id: `${carrier.providerId}:${index}` }))
      : [],
  );
  const carrierCompare = (a: QuoteRow, b: QuoteRow) =>
    a.carrierName.localeCompare(b.carrierName) || a.serviceName.localeCompare(b.serviceName);
  const compareNullable = (a: number | null, b: number | null) =>
    a == null ? (b == null ? 0 : 1) : b == null ? -1 : a - b;
  return rows.sort((a, b) => {
    if (sort === 'price') {
      // Group by exact currency; never compare USD, CNY, or an unknown currency as equivalent.
      return (
        (a.currency || '\uffff').localeCompare(b.currency || '\uffff') ||
        (a.currency && b.currency
          ? compareNullable(numeric(a.totalAmount), numeric(b.totalAmount))
          : 0) ||
        carrierCompare(a, b)
      );
    }
    if (sort === 'transit') {
      return (
        compareNullable(numeric(a.transitDays), numeric(b.transitDays)) || carrierCompare(a, b)
      );
    }
    return carrierCompare(a, b);
  });
}
