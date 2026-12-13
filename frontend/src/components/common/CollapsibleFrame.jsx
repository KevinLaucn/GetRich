import React from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from 'cn';
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame';
import { Collapsible, CollapsibleTrigger, AnimatedCollapsibleContent } from '@/components/ui/collapsible';

export function CollapsibleFrame({
  label, leading, meta, defaultOpen = true, children, className, ...props
}) {
  return (
    <Frame stacked dense spacing="sm" className={cn('w-full shrink-0', className)} {...props}>
      <Collapsible defaultOpen={defaultOpen}>
        <CollapsibleTrigger className="group flex w-full rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <FrameHeader className="flex grow flex-row items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2 text-left text-sm font-medium">
              {leading}
              {label}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {meta}
              <ChevronRight
                className="size-4 text-muted-foreground transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
                aria-hidden="true"
              />
            </span>
          </FrameHeader>
        </CollapsibleTrigger>
        <AnimatedCollapsibleContent>
          <FramePanel>{children}</FramePanel>
        </AnimatedCollapsibleContent>
      </Collapsible>
    </Frame>
  );
}
