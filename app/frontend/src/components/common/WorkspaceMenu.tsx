import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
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
import { WorkspaceMenuRows } from '@/components/common/WorkspaceMenuRows';
import { cn } from 'cn';
import './workspace-menu.css';

export type WorkspaceMenuSurfaceKind = 'dropdown' | 'context' | 'sub';
export type WorkspaceMenuItemKind = 'action' | 'radio' | 'checkbox' | 'sub';

type MenuSurfaceComponent = ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    align?: 'start' | 'center' | 'end';
    side?: 'top' | 'right' | 'bottom' | 'left';
    sideOffset?: number;
  }
>;
type MenuRowComponent = ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    value?: string;
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    disabled?: boolean;
    variant?: string;
    'data-glide-row'?: string;
    'data-menu-check-space'?: string;
  }
>;
const TypedDropdownMenuShortcut = DropdownMenuShortcut as ComponentType<
  ComponentPropsWithoutRef<'span'>
>;

const surfaces: Record<WorkspaceMenuSurfaceKind, MenuSurfaceComponent> = {
  dropdown: DropdownMenuContent as MenuSurfaceComponent,
  context: ContextMenuContent as MenuSurfaceComponent,
  sub: DropdownMenuSubContent as MenuSurfaceComponent,
};
const rows: Record<WorkspaceMenuItemKind, MenuRowComponent> = {
  action: DropdownMenuItem as MenuRowComponent,
  radio: DropdownMenuRadioItem as MenuRowComponent,
  checkbox: DropdownMenuCheckboxItem as MenuRowComponent,
  sub: DropdownMenuSubTrigger as MenuRowComponent,
};

const motion =
  'workspace-menu-surface duration-(--motion-menu-duration) ease-(--motion-menu-ease) data-open:animate-in data-open:fade-in-0 data-open:zoom-in-85! data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-90! data-closed:fill-mode-forwards motion-reduce:animate-none!';
const endAnchor = 'data-[side=bottom]:origin-top-right data-[side=top]:origin-bottom-right';
const anchorOffset =
  'data-[side=bottom]:slide-in-from-top-1.5! data-[side=top]:slide-in-from-bottom-1.5! data-closed:data-[side=bottom]:slide-out-to-top-1 data-closed:data-[side=top]:slide-out-to-bottom-1';

export interface WorkspaceMenuContentProps extends ComponentPropsWithoutRef<'div'> {
  kind?: WorkspaceMenuSurfaceKind;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
  sideOffset?: number;
  styledRows?: boolean;
  children?: ReactNode;
}

export function WorkspaceMenuContent({
  kind = 'dropdown',
  align,
  className,
  styledRows = true,
  children,
  ...props
}: WorkspaceMenuContentProps) {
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
      {styledRows ? <WorkspaceMenuRows>{children}</WorkspaceMenuRows> : children}
    </Surface>
  );
}

export interface WorkspaceMenuItemProps extends ComponentPropsWithoutRef<'div'> {
  kind?: WorkspaceMenuItemKind;
  icon?: ComponentType<{ 'aria-hidden'?: boolean | 'true' | 'false'; className?: string }>;
  label?: string;
  children?: ReactNode;
  rowId?: string;
  shortcut?: ReactNode;
  value?: string;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  closeOnClick?: boolean;
  disabled?: boolean;
  variant?: string;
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
}: WorkspaceMenuItemProps) {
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
        <TypedDropdownMenuShortcut className="workspace-menu-keys" aria-hidden="true">
          {shortcut}
        </TypedDropdownMenuShortcut>
      )}
    </Row>
  );
}
