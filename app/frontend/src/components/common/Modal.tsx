import type { ComponentPropsWithoutRef, ComponentType, ReactElement, ReactNode } from 'react';
import { dialogDismissBinding, shortcutHint } from '@/lib/shortcuts/bindings';
import { WorkspaceDialogContent, type WorkspaceDialogWidth } from './WorkspaceDialogContent';
import { panelGradientHeader, panelHeaderAction, panelHeaderTitle } from './workspace-panel-chrome';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { X } from 'lucide-react';
import { cn } from 'cn';

const TypedDialog = Dialog as ComponentType<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}>;
const TypedDialogClose = DialogClose as ComponentType<{
  disabled?: boolean;
  render?: ReactElement<Record<string, unknown>>;
  children?: ReactNode;
}>;
const TypedDialogHeader = DialogHeader as ComponentType<ComponentPropsWithoutRef<'div'>>;
const TypedDialogTitle = DialogTitle as ComponentType<ComponentPropsWithoutRef<'h2'>>;
const TypedDialogDescription = DialogDescription as ComponentType<ComponentPropsWithoutRef<'p'>>;
const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;

interface ModalCloseProps {
  disabled?: boolean;
  centered?: boolean;
}

function ModalClose({ disabled, centered }: ModalCloseProps) {
  return (
    <TypedDialogClose
      disabled={disabled}
      render={
        <TypedButton
          variant="ghost"
          size="icon-xs"
          className={cn(
            'absolute end-2',
            panelHeaderAction,
            centered ? 'top-1/2 -translate-y-1/2' : 'top-2',
          )}
          aria-label="关闭"
          title={`关闭（${shortcutHint(dialogDismissBinding)}）`}
        />
      }
    >
      <X strokeWidth={2.5} aria-hidden="true" />
    </TypedDialogClose>
  );
}

export interface ModalProps {
  title: ReactNode;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  contentClassName?: string;
  width?: WorkspaceDialogWidth | (string & {});
  dismissDisabled?: boolean;
  compactHeader?: boolean;
  headerVariant?: 'default' | 'gradient';
}

export function Modal({
  title,
  close,
  children,
  footer,
  contentClassName,
  width,
  dismissDisabled,
  compactHeader = false,
  headerVariant = 'default',
}: ModalProps) {
  const gradientHeader = headerVariant === 'gradient';
  return (
    <TypedDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <WorkspaceDialogContent
        width={width}
        showCloseButton={false}
        className={cn(
          footer ? 'flex max-h-[80svh] flex-col overflow-hidden' : 'max-h-[80svh] overflow-y-auto',
          gradientHeader && 'gap-0 p-0',
          contentClassName,
        )}
      >
        <TypedDialogHeader
          className={
            gradientHeader
              ? cn(panelGradientHeader, 'relative shrink-0 px-4 py-2.5 pe-12 text-start')
              : undefined
          }
        >
          <TypedDialogTitle
            className={compactHeader || gradientHeader ? panelHeaderTitle : undefined}
          >
            {title}
          </TypedDialogTitle>
          <TypedDialogDescription className="sr-only">
            查看和处理当前工作台的内容。
          </TypedDialogDescription>
          {gradientHeader && <ModalClose disabled={dismissDisabled} centered />}
        </TypedDialogHeader>
        {!gradientHeader && <ModalClose disabled={dismissDisabled} />}
        <div className={cn('business-dialog', footer && 'min-h-0 flex-1 overflow-y-auto overscroll-contain')}>{children}</div>
        {footer}
      </WorkspaceDialogContent>
    </TypedDialog>
  );
}
