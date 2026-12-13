import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Skeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { dashboardFixtures, dashboardUsdOrders, HOME_RANGES } from '@/services/dashboard';
import { usesExampleData, usesEmptyData } from '@/config/data-source';
import { orderSources, formatUsd, formatShare, formatSnapshotAge } from './order-overview-format';

const OrderOverviewDonut = lazy(() => import('./OrderOverviewDonut'));

function ChangeBadge({ cents, previousCents }) {
  if (!previousCents) {
    return <Badge variant="outline">{cents ? '新增' : '持平'}</Badge>;
  }
  const delta = (cents - previousCents) / previousCents;
  const Icon = delta < 0 ? ArrowDown : ArrowUp;
  if (!delta) return <Badge variant="outline">持平</Badge>;
  return (
    <Badge variant={delta < 0 ? 'destructive-light' : 'success-light'}>
      <Icon aria-hidden="true" />
      {formatShare(Math.abs(delta))}
    </Badge>
  );
}

export function OrderOverview({ profile }) {
  const [range, setRange] = useState('近 7 天');
  const [snapshot] = useState(() => {
    const now = new Date();
    return { now, fixtures: usesExampleData(profile) ? dashboardFixtures(now) : { sales: [] } };
  });
  const hasOrderData = snapshot.fixtures.sales.length > 0;
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!hasOrderData) return;
    const syncClock = () => setClock(Date.now());
    const tick = window.setInterval(syncClock, 60_000);
    document.addEventListener('visibilitychange', syncClock);
    return () => {
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', syncClock);
    };
  }, [hasOrderData]);
  const summary = useMemo(() => dashboardUsdOrders(range, snapshot), [range, snapshot]);
  const channels = summary.channels.map((row) => ({
    ...row,
    ...orderSources[row.channel],
    share: summary.cents ? row.cents / summary.cents : 0,
  }));

  return (
    <Frame
      stacked
      spacing="default"
      className="@container min-w-0"
      role="region"
      aria-label="订单总览"
    >
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <FrameTitle>
          <h1>订单总览</h1>
        </FrameTitle>
        <SegmentedControl
          label="订单总览时间范围"
          role="toolbar"
          variant="outline"
          spacing={0}
          items={HOME_RANGES}
          active={range}
          select={setRange}
        />
      </FrameHeader>

      <FramePanel className="flex min-w-0 flex-col gap-4">
        <div className="grid gap-1" aria-live="polite" aria-atomic="true">
          <span className="text-sm text-muted-foreground">销售额 · USD</span>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <strong
              data-testid="order-overview-total"
              className="text-3xl font-semibold tracking-tight tabular-nums"
            >
              {hasOrderData ? formatUsd(summary.cents) : '—'}
            </strong>
            {hasOrderData && <ChangeBadge {...summary} />}
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">
            {hasOrderData
              ? `上一同期 ${formatUsd(summary.previousCents)}`
              : usesEmptyData(profile)
                ? '暂无订单数据'
                : '订单数据未接入'}
          </span>
        </div>

        <div className="grid min-w-0 items-center gap-3 @lg:grid-cols-[auto_minmax(0,1fr)]">
          <Suspense fallback={<Skeleton className="size-36 justify-self-center rounded-full" />}>
            <OrderOverviewDonut
              channels={channels}
              orders={hasOrderData ? summary.orders : '—'}
              hasSales={summary.cents > 0}
            />
          </Suspense>

          <ul
            className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-x-2 divide-y divide-border"
            aria-label="各渠道美元销售额"
          >
            {channels.map((row) => (
              <li
                key={row.channel}
                className="col-span-full grid grid-cols-subgrid items-center py-2"
              >
                <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                  <span
                    data-order-source={row.key}
                    className="size-2 shrink-0 rounded-full bg-(--order-source)"
                    aria-hidden="true"
                  />
                  <span className="truncate">{row.channel}</span>
                </span>
                <span className="text-end text-sm font-medium tabular-nums">
                  {hasOrderData ? formatUsd(row.cents) : '—'}
                </span>
                <span className="text-end text-xs text-muted-foreground tabular-nums">
                  {hasOrderData ? formatShare(row.share) : '—'}
                </span>
                {hasOrderData && <ChangeBadge {...row} />}
              </li>
            ))}
          </ul>
        </div>
      </FramePanel>

      <FrameFooter className="flex-row flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span className="flex items-center gap-1.5">
          {hasOrderData ? (
            <>
              <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
              <time dateTime={snapshot.now.toISOString()}>
                {formatSnapshotAge(snapshot.now.getTime(), clock)}
              </time>
              <span aria-hidden="true">·</span>
              <span>本地演示</span>
            </>
          ) : (
            <>
              <span
                className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
                aria-hidden="true"
              />
              <span>{usesEmptyData(profile) ? '空状态' : '未连接数据源'}</span>
            </>
          )}
        </span>
        <span className="ms-auto whitespace-nowrap">USD · 未换汇</span>
      </FrameFooter>
    </Frame>
  );
}
