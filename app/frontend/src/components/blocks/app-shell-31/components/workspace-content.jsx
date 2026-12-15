import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

// Empty slots: a hairline carries each edge, so the sheet's shadow stays the
// only lift on this surface. customize: replace with your own cards.
export const SLOT =
  'rounded-[calc(var(--radius)+12px)] border border-(--shell-line) bg-(--shell-sheet) shadow-none ring-0';

// app-shell-28's fill laid over the sheet's own colour, so it reads the same
// on the assistant's tinted surfaces as it does on these white slots.
export const BAR =
  'bg-(--shell-sheet) bg-linear-to-r from-input/50 to-input/50 dark:from-input/30 dark:to-input/30';

/** Four metric slots: one per row on phones, the design's 2x2 cluster from sm. */
const METRIC_SLOTS = ['uptime', 'delay', 'volume', 'battery'];

// The taller slots take app-shell-28's fill whole: a pair of short lines over
// one block.
function FilledSlot({ className }) {
  return (
    <Card aria-hidden="true" className={`${SLOT} ${className}`}>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-6">
        <div className="flex h-10 shrink-0 flex-col gap-2">
          <Skeleton className={`${BAR} min-h-px flex-1`} />
          <Skeleton className={`${BAR} min-h-px flex-1`} />
        </div>
        <Skeleton className={`${BAR} min-h-px flex-1`} />
      </CardContent>
    </Card>
  );
}

// A phone's 80px metric tile is too short for two lines and their gap, so it
// takes the same fill in one step: a label line over its block.
function MetricSlot({ className }) {
  return (
    <Card aria-hidden="true" className={`${SLOT} ${className}`}>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3">
        <Skeleton className={`${BAR} h-4 w-1/2 shrink-0`} />
        <Skeleton className={`${BAR} min-h-px flex-1`} />
      </CardContent>
    </Card>
  );
}

export function WorkspaceContent({ metrics, chart, children }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6">
      {/* The cluster holds the design's 332px square and the wide slot takes
          the rest. Below lg they stack so neither drops under its own height. */}
      <div className="flex flex-col gap-6 lg:h-[332px] lg:shrink-0 lg:flex-row">
        <div className="grid shrink-0 auto-rows-min grid-cols-1 gap-3 sm:grid-cols-2 lg:w-[332px]">
          {metrics ??
            METRIC_SLOTS.map((slot) => (
              <MetricSlot key={slot} className="h-20 sm:h-[120px] lg:h-[160px]" />
            ))}
        </div>
        {chart ?? <FilledSlot className="min-h-40 flex-1 lg:h-auto" />}
      </div>
      {children ?? <FilledSlot className="min-h-screen flex-1 md:min-h-min lg:min-h-[280px]" />}
    </div>
  );
}
