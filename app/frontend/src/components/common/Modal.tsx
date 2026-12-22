import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import { WorkspaceDialogContent, type WorkspaceDialogWidth } from './WorkspaceDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from 'cn';

const TypedDialog = Dialog as ComponentType<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}>;
const TypedDialogHeader = DialogHeader as ComponentType<ComponentPropsWithoutRef<'div'>>;
const TypedDialogTitle = DialogTitle as ComponentType<ComponentPropsWithoutRef<'h2'>>;
const TypedDialogDescription = DialogDescription as ComponentType<ComponentPropsWithoutRef<'p'>>;

export interface ModalProps {
  title: ReactNode;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  contentClassName?: string;
  width?: WorkspaceDialogWidth | (string & {});
  dismissDisabled?: boolean;
  /** Use when the body is already inset by a form, frame, or composer. */
  bodyLayout?: 'inset' | 'flush';
  /** Skip open/close transition animation for high-frequency actions like reply/compose. */
  instant?: boolean;
}

export function Modal({
  title,
  close,
  children,
  footer,
  contentClassName,
  width,
  dismissDisabled,
  bodyLayout = 'inset',
  instant = false,
}: ModalProps) {
  return (
    <TypedDialog
      open
      onOpenChange={(open) => {
        if (!open && !dismissDisabled) close();
      }}
    >
      <WorkspaceDialogContent
        width={width}
        closeDisabled={dismissDisabled}
        bodyLayout={bodyLayout}
        instant={instant}
        className={cn(
          'flex max-h-[80svh] flex-col overflow-hidden',
          bodyLayout === 'flush' && 'gap-0',
          contentClassName,
        )}
      >
        <TypedDialogHeader>
          <TypedDialogTitle>{title}</TypedDialogTitle>
          <TypedDialogDescription className="sr-only">
            查看和处理当前工作台的内容。
          </TypedDialogDescription>
        </TypedDialogHeader>
        <div className="business-dialog min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {children}
        </div>
        {footer}
      </WorkspaceDialogContent>
    </TypedDialog>
  );
}
