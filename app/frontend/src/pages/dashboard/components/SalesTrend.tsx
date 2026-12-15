// ReUI Pro chart-18 / orders-plot: adapted from the configured CollectUI registry.
import { useEffect, useId, useRef, useState } from 'react';
import { cn } from 'cn';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceDot,
  usePlotArea,
  useYAxisScale,
  XAxis,
  YAxis,
} from 'recharts';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { formatUsd } from './order-overview-format';
export interface TrendPoint {
  label: string;
  value: number;
  previous: number;
}

export interface SalesTrendProps {
  points: readonly TrendPoint[];
  range: string;
}

interface PlotSize {
  width: number;
  height: number;
}

interface AxisTickProps {
  x?: number | string;
  y?: number | string;
  payload?: { value: string | number };
}

interface DotPointProps {
  cx?: number;
  cy?: number;
}

interface HighlightColumnProps {
  count: number;
  points?: readonly { x?: number }[];
  top?: number;
  left?: number;
  width?: number;
  height?: number;
}

interface ValuePillProps {
  active?: boolean;
  payload?: readonly { payload?: TrendPoint }[];
  x?: number;
  format: (value: number) => string;
  previousLabel: string | null;
}

const chartConfig = {
  value: {
    label: '销售额',
  },
};
const metric = {
  format: formatUsd,
  tick: (value: number): string => `$${value / 100}`,
};
const TICK_LABEL_SLOT = 56;
const COLUMN_MIN = 12;
const COLUMN_MAX = 40;
// The column overshoots the plot so it also hides the top and zero gridlines.
const COLUMN_BLEED = 4;
const TICK_STEPS = 3;
const HEADROOM = 1.2;
const PILL_GAP = 14;
const REVEAL_DURATION_MS = 600;
const REVEAL_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

// Three even steps whose top clears the peak, so the value pill fits above it.
function niceTicks(max: number): number[] {
  const rough = (Math.max(max, 1) * HEADROOM) / TICK_STEPS;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 1.5, 2, 2.5, 3, 4, 5, 10]
      .map((factor) => factor * magnitude)
      .find((candidate) => candidate >= rough) ?? 10 * magnitude;
  return Array.from(
    {
      length: TICK_STEPS + 1,
    },
    (_, index) => index * step,
  );
}
function columnWidth(plotWidth: number, count: number): number {
  const slot = plotWidth / Math.max(count - 1, 1);
  return Math.min(Math.max(slot, COLUMN_MIN), COLUMN_MAX);
}

/**
 * The aurora area, edge to edge, with a pinned value pill and a pinging
 * latest point. A new `revealKey` remounts it and replays the rise.
 */
export default function SalesTrend({ points: series, range }: SalesTrendProps) {
  const previousLabel = '上期';
  const revealKey = range;
  const className = 'h-56';
  const [size, setSize] = useState<PlotSize | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  // A one-day series has a marker but no area to animate.
  const revealing = series.length > 1 && revealedKey !== revealKey;
  const plotRef = useRef<HTMLDivElement | null>(null);
  const plotReady = size !== null;
  const plotWidth = size?.width ?? 0;
  // Unique per instance, so two plots on one page never share a gradient.
  const uid = useId().replace(/[^\w-]/g, '');
  const ids = {
    stroke: `orders-stroke-${uid}`,
    hue: `orders-hue-${uid}`,
    hatch: `orders-hatch-${uid}`,
    hatchMask: `orders-hatch-mask-${uid}`,
  };
  const curve = 'monotone';
  const latest = series[series.length - 1];
  // An even label stride, so ticks never collide on a narrow plot.
  const maxLabels = Math.max(2, Math.floor(plotWidth / TICK_LABEL_SLOT));
  const tickInterval = Math.ceil(series.length / maxLabels) - 1;
  const yTicks = niceTicks(Math.max(...series.flatMap((point) => [point.value, point.previous])));

  // Mount the chart at its measured size so the first paint already has its
  // final geometry, never the placeholder size.
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({
        width: Math.round(entry.contentRect.width),
        height: Math.round(entry.contentRect.height),
      });
    });
    observer.observe(plot);
    return () => observer.disconnect();
  }, []);

  // Grow every layer up from its baseline with one compositor-timed
  // animation instead of Recharts' per-frame re-renders.
  useEffect(() => {
    const plot = plotRef.current;
    if (!revealing || !plotReady || !plot) return;
    if (
      document.documentElement.dataset.demo === 'frozen' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setRevealedKey(revealKey);
      return;
    }
    let frame = 0;
    let animations: Animation[] = [];
    const start = (): void => {
      const fill = plot.querySelector<SVGGraphicsElement>('.recharts-area-area');
      const shapes = plot.querySelectorAll<SVGElement>('.recharts-area-area, .recharts-area-curve');
      if (!fill) {
        frame = window.requestAnimationFrame(start);
        return;
      }
      const { y, height } = fill.getBBox();
      animations = Array.from(shapes, (shape) => {
        shape.style.transformBox = 'view-box';
        shape.style.transformOrigin = `0 ${y + height}px`;
        return shape.animate(
          [
            {
              opacity: 1,
              transform: 'scaleY(0)',
            },
            {
              opacity: 1,
              transform: 'scaleY(1)',
            },
          ],
          {
            duration: REVEAL_DURATION_MS,
            easing: REVEAL_EASING,
            fill: 'both',
          },
        );
      });
      Promise.all(animations.map((animation) => animation.finished)).then(
        () => setRevealedKey(revealKey),
        () => {},
      );
    };
    frame = window.requestAnimationFrame(start);
    return () => {
      window.cancelAnimationFrame(frame);
      animations.forEach((animation) => animation.cancel());
    };
  }, [revealing, plotReady, revealKey]);
  return (
    <div
      ref={plotRef}
      className={cn(
        'h-80 w-full',
        revealing && '[&_.recharts-area-area]:opacity-0 [&_.recharts-area-curve]:opacity-0',
        className,
      )}
    >
      {size && (
        <ChartContainer
          key={revealKey}
          config={chartConfig}
          aria-label="逐日美元销售额"
          initialDimension={size}
          // The latest-point ping may overhang the plot edge; Recharts 3 focuses
          // a z-index layer on click, which would outline the plot.
          className={cn(
            'h-80 w-full [&_.recharts-surface]:overflow-visible [&_[class*=recharts-zIndex-layer]]:outline-hidden',
            className,
          )}
        >
          <AreaChart
            accessibilityLayer
            data={[...series]}
            margin={{
              top: 48,
              right: 8,
              bottom: 0,
              left: 8,
            }}
          >
            <defs>
              <AuroraGradient id={ids.stroke} />
              <AuroraGradient id={ids.hue} />
              {/* Fine diagonal lines the area's aurora shows through. */}
              <pattern
                id={ids.hatch}
                width="4"
                height="4"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="4" stroke="white" />
              </pattern>
              <mask id={ids.hatchMask}>
                <rect width="100%" height="100%" fill={`url(#${ids.hatch})`} />
              </mask>
            </defs>
            <CartesianGrid vertical={false} strokeDasharray="4 4" />
            <XAxis
              dataKey="label"
              axisLine={false}
              tickLine={false}
              tickMargin={10}
              height={28}
              interval={tickInterval}
              // The edge labels anchor inward so the area runs edge to edge.
              tick={({ x, y, payload }: AxisTickProps) => (
                <text
                  x={x}
                  y={y}
                  dy="0.71em"
                  textAnchor={
                    Number(x) <= 9 ? 'start' : Number(x) >= plotWidth - 9 ? 'end' : 'middle'
                  }
                  className="fill-muted-foreground"
                >
                  {payload?.value}
                </text>
              )}
            />
            <YAxis
              // Mirrored, the axis draws inside the plot and reserves no width.
              mirror
              width={48}
              domain={[0, yTicks[yTicks.length - 1]]}
              ticks={yTicks}
              axisLine={false}
              tickLine={false}
              // Labels ride just above their gridline inside the plot, with a
              // card-coloured halo; the zero tick stays blank.
              tick={({ y, payload }: AxisTickProps) => (
                <text
                  x={0}
                  y={y}
                  dy={-6}
                  stroke="var(--color-card)"
                  strokeWidth={4}
                  strokeLinejoin="round"
                  paintOrder="stroke"
                  className="fill-muted-foreground tabular-nums"
                >
                  {payload?.value === 0 ? '' : metric.tick(Number(payload?.value ?? 0))}
                </text>
              )}
            />
            <ChartTooltip
              cursor={<HighlightColumn count={series.length} />}
              position={{
                x: 0,
                y: 0,
              }}
              // Pinned to the middle slot once the rise settles; it then
              // follows the pointer and stays where the pointer leaves it.
              defaultIndex={Math.floor(series.length / 2)}
              active={!revealing}
              isAnimationActive={false}
              content={({
                active,
                payload,
                coordinate,
              }: {
                active?: boolean;
                payload?: readonly { payload?: TrendPoint }[];
                coordinate?: { x?: number };
              }) => (
                <ValuePill
                  active={active}
                  payload={payload}
                  x={coordinate?.x}
                  format={metric.format}
                  previousLabel={previousLabel}
                />
              )}
            />
            {/* This period: the aurora seen through the hatch mask. */}
            <Area
              dataKey="value"
              type={curve}
              zIndex={1115}
              fill={`url(#${ids.hue})`}
              fillOpacity={0.7}
              mask={`url(#${ids.hatchMask})`}
              stroke="none"
              tooltipType="none"
              dot={false}
              activeDot={false}
              isAnimationActive={false}
            />
            <Area
              dataKey="value"
              type={curve}
              // Above the hover column, below the active dot.
              zIndex={1150}
              fill="none"
              stroke={`url(#${ids.stroke})`}
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
              dot={false}
              activeDot={({ cx, cy }: DotPointProps) =>
                revealing ? (
                  <g />
                ) : (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={5}
                    fill="var(--color-card)"
                    stroke="var(--color-chart-context)"
                    strokeWidth={2.5}
                    className="animate-in fade-in slide-in-from-bottom-2 transition-[cx,cy] duration-200 ease-out motion-reduce:animate-none motion-reduce:transition-none"
                  />
                )
              }
              isAnimationActive={false}
            />
            {revealing ? null : (
              <ReferenceDot
                x={latest.label}
                y={latest.value}
                zIndex={1170}
                shape={(props: DotPointProps) => <GlassPing cx={props.cx} cy={props.cy} />}
              />
            )}
          </AreaChart>
        </ChartContainer>
      )}
    </div>
  );
}

// Use the theme’s chart series tones, not operational status colors.
function AuroraGradient({ id }: { id: string }) {
  return (
    <linearGradient id={id} x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stopColor="var(--color-chart-trend-start)" />
      <stop offset="55%" stopColor="var(--color-chart-volume)" />
      <stop offset="100%" stopColor="var(--color-chart-trend-end)" />
    </linearGradient>
  );
}

// The latest point: a glass bead with a slow ring that pings outward.
function GlassPing({ cx, cy }: DotPointProps) {
  if (cx === undefined || cy === undefined) return null;
  return (
    <g className="animate-in fade-in pointer-events-none duration-300">
      <circle
        cx={cx}
        cy={cy}
        r={6}
        className="origin-center animate-ping fill-(--color-chart-context) opacity-40 [animation-duration:2s] [transform-box:fill-box] motion-reduce:hidden [html[data-demo=frozen]_&]:hidden"
      />
      <circle
        cx={cx}
        cy={cy}
        r={7}
        fillOpacity={0.3}
        strokeWidth={1.5}
        className="fill-(--color-chart-context) stroke-(--color-chart-context)"
      />
      <circle cx={cx} cy={cy} r={3.5} className="fill-(--color-chart-context)" />
      <circle cx={cx - 1.25} cy={cy - 1.5} r={1.25} fill="var(--color-card)" fillOpacity={0.85} />
    </g>
  );
}

// Recharts clones the cursor with the plot box and the active x position.
function HighlightColumn({
  count,
  points,
  top = 0,
  left = 0,
  width = 0,
  height = 0,
}: HighlightColumnProps) {
  const x = points?.[0]?.x;
  if (x === undefined) return null;
  const half = columnWidth(width, count) / 2;
  // Clipped to the first and last points, where the area ends, so an edge
  // column never shows a seam.
  const start = Math.max(left, x - half);
  const end = Math.min(left + width, x + half);
  // The group glides between slots; the column itself rises in once.
  return (
    <g
      style={{
        transform: `translateX(${start}px)`,
      }}
      className="pointer-events-none transition-transform duration-200 ease-out motion-reduce:transition-none"
    >
      <rect
        x={0}
        y={top - COLUMN_BLEED}
        width={end - start}
        height={height + COLUMN_BLEED * 2}
        rx={6}
        className="fill-muted animate-in fade-in slide-in-from-bottom-4 duration-300 motion-reduce:animate-none"
      />
    </g>
  );
}

// Docks above the active dot and stays inside the plot at either edge.
function ValuePill({ active, payload, x, format, previousLabel }: ValuePillProps) {
  const yScale = useYAxisScale();
  const plot = usePlotArea();
  const point = payload?.[0]?.payload;
  const y = point ? yScale?.(point.value) : undefined;
  if (!active || !point || x === undefined || y === undefined || !plot) {
    return null;
  }
  return (
    <div
      className="pointer-events-none w-max transition-transform duration-200 ease-out motion-reduce:transition-none"
      style={{
        transform: `translate(clamp(${plot.x}px, calc(${x}px - 50%), calc(${plot.x + plot.width}px - 100%)), calc(${y - PILL_GAP}px - 100%))`,
      }}
    >
      <div className="animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none">
        <ChartTooltipContent
          active
          hideLabel
          className="min-w-0"
          payload={payload}
          formatter={(_value: unknown, name: unknown) =>
            name === 'value' ? (
              <div className="grid grid-cols-[auto_auto] items-center gap-x-3 gap-y-1">
                <span className="text-muted-foreground">{point.label}</span>
                <span className="text-foreground text-right font-medium tabular-nums">
                  {format(point.value)}
                </span>
                {previousLabel === null ? null : (
                  <>
                    <span className="text-muted-foreground">{previousLabel}</span>
                    <span className="text-muted-foreground text-right tabular-nums">
                      {format(point.previous)}
                    </span>
                  </>
                )}
              </div>
            ) : null
          }
        />
      </div>
    </div>
  );
}
