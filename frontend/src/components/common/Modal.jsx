import { dialogDismissBinding, shortcutHint } from '@/lib/shortcuts/bindings';
import { WorkspaceDialogContent } from './WorkspaceDialogContent';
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

function ModalClose({ disabled, centered }) {
  return (
    <DialogClose
      disabled={disabled}
      render={
        <Button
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
    </DialogClose>
  );
}

export function Modal({
  title,
  close,
  children,
  contentClassName,
  width,
  dismissDisabled,
  compactHeader = false,
  headerVariant = 'default',
}) {
  const gradientHeader = headerVariant === 'gradient';
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <WorkspaceDialogContent
        width={width}
        showCloseButton={false}
        className={cn(
          'max-h-[80svh] overflow-y-auto',
          gradientHeader && 'gap-0 p-0',
          contentClassName,
        )}
      >
        <DialogHeader
          className={
            gradientHeader
              ? cn(panelGradientHeader, 'relative px-4 py-2.5 pe-12 text-start')
              : undefined
          }
        >
          <DialogTitle
            className={compactHeader || gradientHeader ? panelHeaderTitle : undefined}
          >
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">查看和处理当前工作台的内容。</DialogDescription>
          {gradientHeader && <ModalClose disabled={dismissDisabled} centered />}
        </DialogHeader>
        {!gradientHeader && <ModalClose disabled={dismissDisabled} />}
        <div className="business-dialog">{children}</div>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
