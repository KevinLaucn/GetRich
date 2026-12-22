import type { ComponentPropsWithoutRef, ComponentType } from 'react';
import { DialogContent } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

const widths = {
  default: undefined,
  wide: 'sm:max-w-[min(var(--container-3xl),calc(100%_-_2rem))]',
} as const;

export type WorkspaceDialogWidth = keyof typeof widths;

interface DialogContentProps extends ComponentPropsWithoutRef<'div'> {
  showCloseButton?: boolean;
  closeDisabled?: boolean;
  closeLabel?: string;
  bodyLayout?: 'inset' | 'flush';
  instant?: boolean;
}

const TypedDialogContent = DialogContent as ComponentType<DialogContentProps>;

export interface WorkspaceDialogContentProps extends DialogContentProps {
  width?: WorkspaceDialogWidth | (string & {});
}

export function WorkspaceDialogContent({
  width = 'default',
  className,
  ...props
}: WorkspaceDialogContentProps) {
  const widthClass =
    width in widths ? widths[width as WorkspaceDialogWidth] : undefined;
  return <TypedDialogContent className={cn(widthClass, className)} {...props} />;
}
