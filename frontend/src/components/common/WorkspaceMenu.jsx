import { ContextMenuContent } from '@/components/ui/context-menu';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioItem,
  DropdownMenuShortcut,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { MenuGlide } from '@/components/common/MenuGlide';
import { cn } from 'cn';
import './workspace-menu.css';

const surfaces = {
  dropdown: DropdownMenuContent,
  context: ContextMenuContent,
  sub: DropdownMenuSubContent,
};
const rows = {
  action: DropdownMenuItem,
  radio: DropdownMenuRadioItem,
  checkbox: DropdownMenuCheckboxItem,
  sub: DropdownMenuSubTrigger,
};

const motion =
  'workspace-menu-surface duration-(--motion-menu-duration) ease-(--motion-menu-ease) data-open:animate-in data-open:fade-in-0 data-open:zoom-in-85! data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-90! data-closed:fill-mode-forwards motion-reduce:animate-none!';
const endAnchor = 'data-[side=bottom]:origin-top-right data-[side=top]:origin-bottom-right';
const anchorOffset =
  'data-[side=bottom]:slide-in-from-top-1.5! data-[side=top]:slide-in-from-bottom-1.5! data-closed:data-[side=bottom]:slide-out-to-top-1 data-closed:data-[side=top]:slide-out-to-bottom-1';

export function WorkspaceMenuContent({
  kind = 'dropdown',
  align,
  className,
  glide = true,
  children,
  ...props
}) {
  const Surface = surfaces[kind];
  const placement = kind === 'context' ? {} : { align };
  return (
    <Surface
      {...placement}
      className={cn(
        className ?? (kind === 'sub' ? 'min-w-36' : 'w-56 min-w-56'),
        motion,
        kind !== 'context' && anchorOffset,
        kind === 'dropdown' && align === 'end' && endAnchor,
      )}
      {...props}
    >
      {glide ? <MenuGlide>{children}</MenuGlide> : children}
    </Surface>
  );
}

export function WorkspaceMenuItem({
  kind = 'action',
  icon: Icon,
  label,
  children,
  rowId,
  shortcut,
  className,
  ...props
}) {
  const Row = rows[kind];
  return (
    <Row
      data-glide-row={rowId ?? label}
      data-menu-check-space={kind === 'radio' ? '' : undefined}
      className={cn('workspace-menu-item', className)}
      {...props}
    >
      {Icon && <Icon aria-hidden="true" />} {children ?? label}
      {shortcut && (
        <DropdownMenuShortcut className="workspace-menu-keys" aria-hidden="true">
          {shortcut}
        </DropdownMenuShortcut>
      )}
    </Row>
  );
}
