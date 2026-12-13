import { Line, LineChart, Bar, BarChart, CartesianGrid, XAxis, YAxis, LabelList } from 'recharts';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
const config = { orders: { label: '订单量', color: 'var(--color-unread)' } };
export function DashboardCharts({ kind, data, channel }) {
  if (kind === 'countries') {
    const rows = data.map((row) => ({
      ...row,
      summary: `${row.orders} 单 · ${row.share.toFixed(1)}%`,
    }));
    return (
      <ChartContainer
        config={config}
        className="h-64 w-full aspect-auto"
        aria-label="收货国家订单量和占比"
      >
        <BarChart accessibilityLayer data={rows} layout="vertical" margin={{ left: 0, right: 100 }}>
          <XAxis type="number" dataKey="orders" hide />
          <YAxis type="category" dataKey="name" width={56} axisLine={false} tickLine={false} />
          <ChartTooltip cursor={false} content={<ChartTooltipContent nameKey="orders" />} />
          <Bar dataKey="orders" fill="var(--color-orders)" radius={4} isAnimationActive={false}>
            <LabelList dataKey="summary" position="right" className="fill-foreground text-xs" />
          </Bar>
        </BarChart>
      </ChartContainer>
    );
  }
  const rows = data.map((row) => ({
    ...row,
    orders: channel === '全渠道' ? row.total : row[channel],
  }));
  return (
    <ChartContainer
      config={config}
      className="h-64 w-full aspect-auto"
      aria-label={`${channel}每日订单趋势`}
    >
      <LineChart accessibilityLayer data={rows} margin={{ left: 0, right: 16, top: 12, bottom: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" tickLine={false} axisLine={false} minTickGap={24} />
        <YAxis allowDecimals={false} tickLine={false} axisLine={false} width={36} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <Line
          dataKey="orders"
          type="linear"
          stroke="var(--color-orders)"
          strokeWidth={2}
          dot={rows.length === 1}
          isAnimationActive={false}
        />
      </LineChart>
    </ChartContainer>
  );
}
