// ReUI Pro chart-13 / inflow-donut: adapted from the configured CollectUI registry.
/**
 * Preserves the Pro inflow ring geometry and hover behavior. Colors and data
 * come from the home order breakdown, without the original sample categories.
 */
import { useSyncExternalStore } from 'react';
import { Cell, Pie, PieChart, Sector } from 'recharts';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { formatShare, formatUsd } from './order-overview-format';

const chartConfig = { cents: { label: '销售额' } };

/** The house chart rhythm: 400ms on the house ease-out, which Recharts parses
 *  at runtime; its own "ease-out" keyword is an ease-in-out. */
const SLICE_MOTION = {
  animationDuration: 400,
  animationEasing: 'cubic-bezier(0.23, 1, 0.32, 1)' as React.ComponentProps<typeof Pie>['animationEasing'],
  animationBegin: 0,
};
const SIZE = 160;
const RING = {
  inner: 56,
  outer: 76,
  corner: 6,
};

export interface OrderChannelSlice {
  channel: string;
  cents: number;
  orders: number;
  key: string;
  fill: string;
  share: number;
}

export interface OrderOverviewDonutProps {
  channels: readonly OrderChannelSlice[];
  orders: number;
}

interface ActiveSliceProps {
  cx?: number;
  cy?: number;
  innerRadius?: number;
  outerRadius?: number;
  startAngle?: number;
  endAngle?: number;
  fill?: string;
}

/** Follows the preview's frozen flag, so a frozen demo draws at rest. */
function subscribeDemo(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-demo'],
  });
  return () => observer.disconnect();
}
function useFrozenDemo(): boolean {
  return useSyncExternalStore(
    subscribeDemo,
    () => document.documentElement.dataset.demo === 'frozen',
    () => false,
  );
}

/** The hovered slice steps out by 4px, with no transition: hover is instant. */
function ActiveSlice(props: ActiveSliceProps) {
  return (
    <Sector
      cx={props.cx}
      cy={props.cy}
      innerRadius={props.innerRadius}
      outerRadius={(props.outerRadius ?? RING.outer) + 4}
      startAngle={props.startAngle}
      endAngle={props.endAngle}
      cornerRadius={RING.corner}
      fill={props.fill}
    />
  );
}
function SliceTooltip({ slice }: { slice: OrderChannelSlice }) {
  return (
    <div className="flex min-w-48 items-center gap-2">
      <span
        data-order-source={slice.key}
        className="size-2 shrink-0 rounded-full bg-(--order-source)"
        aria-hidden="true"
      />
      <span className="text-muted-foreground min-w-0 flex-1 truncate">{slice.channel}</span>
      <span className="text-foreground font-medium tabular-nums">{formatUsd(slice.cents)}</span>
      <span className="text-muted-foreground w-8 text-end tabular-nums">
        {formatShare(slice.share)}
      </span>
    </div>
  );
}
export default function OrderOverviewDonut({ channels, orders }: OrderOverviewDonutProps) {
  const slices = channels.filter((row) => row.cents > 0);
  const label = `美元销售额渠道占比：${channels.map((row) => `${row.channel} ${formatShare(row.share)}`).join('，')}`;
  const frozen = useFrozenDemo();
  return (
    // Centred while stacked over the legend, beside it once there is room.
    <div className="relative size-40 shrink-0 justify-self-center">
      {/* The centre sits under the chart, so the tooltip paints above it */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5"
      >
        <span className="text-xl font-semibold tracking-tight tabular-nums">{orders}</span>
        <span className="text-muted-foreground text-xs">美元订单</span>
      </div>

      <ChartContainer
        role="img"
        aria-label={label}
        className="relative aspect-square size-40"
        config={chartConfig}
        initialDimension={{
          width: SIZE,
          height: SIZE,
        }}
      >
        <PieChart
          margin={{
            top: 4,
            right: 4,
            bottom: 4,
            left: 4,
          }}
        >
          {/* Free to leave the small plot, so it is never clipped by it */}
          <ChartTooltip
            cursor={false}
            isAnimationActive={false}
            allowEscapeViewBox={{
              x: true,
              y: true,
            }}
            wrapperStyle={{
              zIndex: 10,
            }}
            content={
              <ChartTooltipContent
                hideLabel
                hideIndicator
                formatter={(_value: unknown, _name: unknown, item: { payload?: OrderChannelSlice }) =>
                  item.payload ? <SliceTooltip slice={item.payload} /> : null
                }
              />
            }
          />
          <Pie
            data={slices}
            dataKey="cents"
            nameKey="channel"
            startAngle={90}
            endAngle={-270}
            innerRadius={RING.inner}
            outerRadius={RING.outer}
            paddingAngle={3}
            cornerRadius={RING.corner}
            stroke="none"
            activeShape={ActiveSlice as never}
            {...SLICE_MOTION}
            // Off for the frozen demo; "auto" honours reduced motion.
            isAnimationActive={frozen ? false : 'auto'}
          >
            {slices.map((slice) => (
              <Cell key={slice.key} fill={slice.fill} />
            ))}
          </Pie>
        </PieChart>
      </ChartContainer>
    </div>
  );
}
