import { lazy, Suspense } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { orderSources, formatShare } from './order-overview-format';

const OrderOverviewDonut = lazy(() => import('./OrderOverviewDonut'));

export function OrderOverview({ summary }) {
  const channels = summary.channels.map((row) => ({
    ...row,
    ...orderSources[row.channel],
    share: summary.cents ? row.cents / summary.cents : 0,
  }));

  return (
    <div className="grid min-w-0 items-center gap-2">
      <Suspense fallback={<Skeleton className="size-40 justify-self-center rounded-full" />}>
        <OrderOverviewDonut channels={channels} orders={summary.orders} />
      </Suspense>
      <ul className="grid divide-y divide-border" aria-label="各渠道美元订单数和销售额占比">
        {channels.map((row) => (
          <li
            key={row.channel}
            className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 py-1.5"
          >
            <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
              <span
                data-order-source={row.key}
                className="size-2 shrink-0 rounded-full bg-(--order-source)"
                aria-hidden="true"
              />
              <span className="truncate">{row.channel}</span>
            </span>
            <span className="text-end text-sm tabular-nums">{row.orders} 单</span>
            <span className="text-end text-xs text-muted-foreground tabular-nums">
              {formatShare(row.share)}
            </span>
          </li>
        ))}
      </ul>
      <span className="text-xs text-muted-foreground">占比按美元销售额计算</span>
    </div>
  );
}
