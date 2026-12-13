import { WorkspaceDialogContent } from './WorkspaceDialogContent';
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
import { useWorkspaceTabRail } from './WorkspaceTabs';

function CompactDialogClose() {
  const rail = useWorkspaceTabRail({ className: 'workspace-dialog-close absolute right-2 top-2' });
  return (
    <div {...rail.props}>
      {rail.hover}
      <DialogClose
        data-glide-row="close"
        render={<Button variant="ghost" size="icon-xs" aria-label="关闭" />}
      >
        <X />
      </DialogClose>
    </div>
  );
}

export function Modal({ title, close, children, contentClassName, width, compactHeader = false }) {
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
        className={cn('max-h-[80svh] overflow-y-auto', contentClassName)}
      >
        <DialogHeader>
          <DialogTitle className={compactHeader ? 'text-(length:--font-size-ui)' : undefined}>
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">查看和处理当前工作台的内容。</DialogDescription>
        </DialogHeader>
        {compactHeader ? (
          <CompactDialogClose />
        ) : (
          <DialogClose
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className="absolute right-2 top-2"
                aria-label="关闭"
              />
            }
          >
            <X />
          </DialogClose>
        )}
        <div className="business-dialog">{children}</div>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
