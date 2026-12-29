import * as React from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { cn } from 'cn';

import { ariaShortcut, dialogDismissBinding, shortcutHint } from '@/lib/shortcuts/bindings';
import { Button } from "@/components/ui/button";
import { XIcon } from 'lucide-react';

function Dialog({ ...props }) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }) {
  return (
    <DialogPrimitive.Close
      data-slot="dialog-close"
      aria-keyshortcuts={props.disabled ? undefined : ariaShortcut(dialogDismissBinding)}
      {...props}
    />
  );
}

function DialogOverlay({ className, instant = false, ...props }) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        'fixed inset-0 isolate z-50 bg-black/10 supports-backdrop-filter:backdrop-blur-xs',
        !instant &&
          'duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  overlayProps,
  showOverlay = true,
  showCloseButton = true,
  closeDisabled = false,
  closeLabel = '关闭',
  bodyLayout = 'inset',
  instant = false,
  ...props
}) {
  return (
    <DialogPortal>
      {showOverlay && <DialogOverlay instant={instant} {...overlayProps} />}
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        data-dialog-body={bodyLayout}
        data-dialog-has-close={showCloseButton || undefined}
        className={cn(
          'fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[calc(100dvh-var(--space-dialog-header-inline)*2)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover workspace-dialog-inset text-sm text-popover-foreground ring-1 ring-foreground/10 outline-none sm:max-w-sm',
          !instant &&
            'duration-100 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
        initialFocus={false}
        finalFocus={false}
      >
        {children}
        {showCloseButton && <DialogCornerClose disabled={closeDisabled} label={closeLabel} />}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

function DialogCornerClose({ Close = DialogClose, disabled = false, label = '关闭' }) {
  return (
    <Close
      aria-label={label}
      title={disabled ? undefined : `${label}（${shortcutHint(dialogDismissBinding)}）`}
      disabled={disabled}
      data-dialog-corner-close=""
      render={
        <Button
          variant="ghost"
          size="icon-xs"
          className="absolute top-(--space-dialog-close-offset) end-(--space-dialog-close-offset) size-(--size-dialog-close) cursor-pointer rounded-full bg-transparent"
        />
      }
    >
      <XIcon className="size-(--size-dialog-close-icon)" strokeWidth={2.5} aria-hidden="true" />
    </Close>
  );
}

function DialogHeader({ className, variant = 'default', ...props }) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        'workspace-dialog-header flex flex-col',
        variant === 'brand' ? 'items-center pt-5 text-center' : 'workspace-card-surface',
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, showCloseButton = false, children, ...props }) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'workspace-dialog-footer flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 sm:flex-row sm:justify-end',
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>}
    </div>
  );
}

function DialogTitle({ className, ...props }) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('workspace-dialog-title font-heading', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogCornerClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
