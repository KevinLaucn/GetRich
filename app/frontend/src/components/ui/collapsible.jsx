import { Collapsible as CollapsiblePrimitive } from '@base-ui/react/collapsible';
import { cn } from 'cn';

function Collapsible({ ...props }) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ ...props }) {
  return <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />;
}

function CollapsibleContent({ ...props }) {
  return <CollapsiblePrimitive.Panel data-slot="collapsible-content" {...props} />;
}

function AnimatedCollapsibleContent({ className, ...props }) {
  return (
    <CollapsibleContent
      className={cn(
        'h-(--collapsible-panel-height) min-w-0 overflow-hidden opacity-100 transition-[height,opacity] duration-(--motion-disclosure-duration) ease-(--motion-glide-ease) data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0 motion-reduce:transition-none',
        className,
      )}
      {...props}
    />
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent, AnimatedCollapsibleContent };
