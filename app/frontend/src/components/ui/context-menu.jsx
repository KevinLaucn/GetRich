import { ContextMenu as MenuPrimitive } from '@base-ui/react/context-menu';
import { cn } from '@/lib/utils';

export const ContextMenu = MenuPrimitive.Root;
export const ContextMenuTrigger = MenuPrimitive.Trigger;

export function ContextMenuContent({ className, ...props }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        className="isolate z-50 outline-none"
        side="bottom"
        align="start"
        sideOffset={4}
      >
        <MenuPrimitive.Popup
          data-slot="context-menu-content"
          className={cn(
            'max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none',
            className,
          )}
          {...props}
          initialFocus={false}
          finalFocus={false}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}
