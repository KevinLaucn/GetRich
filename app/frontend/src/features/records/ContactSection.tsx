import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import {
  Collapsible,
  CollapsibleTrigger,
  AnimatedCollapsibleContent,
} from '@/components/ui/collapsible';
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame';
import { Separator } from '@/components/ui/separator';

export function ContactSection({
  title,
  count,
  action,
  detailed,
  children,
}: {
  title: string;
  count?: number;
  detailed?: boolean;
  action?: (expand: () => void) => ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  if (detailed) {
    return (
      <Frame spacing="sm">
        <FrameHeader className="min-h-(--size-workspace-toolbar-compact) flex-row flex-wrap items-center justify-between gap-2 py-1">
          <FrameTitle className="flex items-center gap-1.5">
            {title}
            {count != null && <WorkspaceNavigationCount>{count}</WorkspaceNavigationCount>}
          </FrameTitle>
          {action?.(() => {})}
        </FrameHeader>
        <FramePanel>{children}</FramePanel>
      </Frame>
    );
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
      <Separator />
      <div className="flex min-w-0 items-center justify-between gap-2 pt-2">
        <h3 className="min-w-0 flex-1">
          <CollapsibleTrigger className="group flex min-h-8 w-full items-center gap-1.5 text-sm font-medium hover:text-primary focus-visible:outline-2 focus-visible:outline-ring">
            <ChevronDown
              aria-hidden="true"
              className="size-3.5 text-muted-foreground group-aria-[expanded=false]:-rotate-90"
            />
            {title}
            {count != null && <WorkspaceNavigationCount>{count}</WorkspaceNavigationCount>}
          </CollapsibleTrigger>
        </h3>
        {action?.(() => setOpen(true))}
      </div>
      <AnimatedCollapsibleContent>
        <div className="min-w-0 pt-1 pb-2">{children}</div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}
