import { Cell, Pie, PieChart, Sector } from 'recharts';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { formatUsd, formatShare } from './order-overview-format';

const ringSize = 144;
const chartConfig = { cents: { label: '销售额 · USD' } };

function HighlightedSector(props) {
  return <Sector {...props} outerRadius={props.outerRadius + 3} />;
}

export default function OrderOverviewDonut({ channels, orders, hasSales }) {
  const slices = hasSales
    ? channels.filter((row) => row.cents > 0)
    : [{ key: 'empty', channel: '暂无美元销售额', cents: 1 }];
  const label = hasSales
    ? channels.map((row) => `${row.channel} ${formatShare(row.share)}`).join('，')
    : '所选时段暂无美元销售额';

  return (
    <div className="relative flex size-36 shrink-0 items-center justify-center justify-self-center">
      <div
        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center"
        aria-hidden="true"
      >
        <strong className="text-2xl font-semibold tracking-tight tabular-nums">{orders}</strong>
        <span className="text-xs text-muted-foreground">美元订单</span>
      </div>
      <ChartContainer
        className="relative size-36"
        config={chartConfig}
        initialDimension={{ width: ringSize, height: ringSize }}
        role="img"
        aria-label={`美元销售额渠道占比：${label}`}
      >
        <PieChart>
          {hasSales && (
            <ChartTooltip
              cursor={false}
              allowEscapeViewBox={{ x: true, y: true }}
              content={
                <ChartTooltipContent
                  hideLabel
                  hideIndicator
                  formatter={(_, _name, item) => (
                    <span className="flex min-w-0 items-center gap-2 tabular-nums">
                      <span>{item.payload.channel}</span>
                      <strong>{formatUsd(item.payload.cents)}</strong>
                      <span className="text-muted-foreground">
                        {formatShare(item.payload.share)}
                      </span>
                    </span>
                  )}
                />
              }
            />
          )}
          <Pie
            data={slices}
            dataKey="cents"
            nameKey="channel"
            startAngle={90}
            endAngle={-270}
            innerRadius="65%"
            outerRadius="91%"
            paddingAngle={slices.length > 1 ? 3 : 0}
            cornerRadius={6}
            stroke="none"
            activeShape={hasSales ? HighlightedSector : undefined}
            animationDuration={400}
            animationEasing="cubic-bezier(0.23, 1, 0.32, 1)"
            isAnimationActive={hasSales ? 'auto' : false}
          >
            {slices.map(({ key }) => (
              <Cell key={key} data-order-source={key} fill="var(--order-source)" />
            ))}
          </Pie>
        </PieChart>
      </ChartContainer>
    </div>
  );
}
