import { cn } from 'cn';
import { Skeleton } from '@/components/ui/skeleton';

import { BAR } from './workspace-content';

// The design's message shape, a 14px corner.
const MESSAGE = 'shrink-0 rounded-[calc(var(--radius)+4px)]';

// The thread line that joins one step of the exchange to the next.
function ThreadLine() {
  return (
    <div className="flex h-5 shrink-0 pl-[25px]">
      <span className="border-l border-(--shell-line)" />
    </div>
  );
}

// The assistant in skeleton, each surface at its size in the slots' own fill.
// customize: put your assistant in the panel.
export function AssistantPanel({
  children,
  docked = false,
  className,
  id = 'workspace-assistant',
  label = '招财 AI',
}) {
  return (
    <aside
      aria-label={label}
      id={id}
      className={cn(
        'w-80 shrink-0 flex-col pt-11 xl:w-96',
        docked ? 'flex' : 'hidden min-[1200px]:flex',
        className,
      )}
    >
      <div
        aria-hidden={children ? undefined : true}
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[calc(var(--radius)+12px)] bg-(--shell-panel) p-1 shadow-(--assistant-panel-shadow)"
      >
        {children ?? (
          <>
            {/* The header. */}
            <Skeleton className={`${BAR} h-9 shrink-0 rounded-[calc(var(--radius)+8px)]`} />

            {/* The exchange sits at the foot of the thread, newest last. */}
            <div className="flex min-h-0 flex-1 flex-col justify-end p-1">
              <Skeleton className={`${BAR} ${MESSAGE} h-17.5`} />
              <ThreadLine />
              <div className="flex shrink-0 items-center gap-2 self-start px-3">
                <Skeleton className={`${BAR} h-4.5 w-15 rounded-full`} />
                <Skeleton className={`${BAR} h-2.5 w-19`} />
              </div>
              <ThreadLine />
              <Skeleton className={`${BAR} ${MESSAGE} h-42.5`} />
            </div>

            {/* The composer. */}
            <Skeleton className={`${BAR} h-10.5 shrink-0 rounded-full`} />
          </>
        )}
      </div>
    </aside>
  );
}
