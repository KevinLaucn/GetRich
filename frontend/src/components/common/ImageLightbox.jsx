import { useRef } from 'react';
import { useImageOriginMotion } from './useImageOriginMotion';
import { Maximize2, X } from 'lucide-react';
import { AttachmentTrigger } from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

export function ImageLightbox({ src, name, disabled, originRef, cover = false, coverOnly = false, triggerClassName, children }) {
  const { setPopup, onOpenChange } = useImageOriginMotion(originRef);
  const backdrop = useRef(null);
  const label = '放大 ' + name;
  function change(open) {
    if (!open && backdrop.current) {
      const opacity = getComputedStyle(backdrop.current).opacity;
      backdrop.current.style.setProperty('--image-lightbox-close-opacity', opacity);
    }
    onOpenChange(open);
  }
  return (
    <Dialog onOpenChange={change}>
      {(cover || coverOnly) && (
        <DialogTrigger
          aria-label={'查看原图 ' + name}
          tabIndex={coverOnly ? undefined : -1}
          aria-disabled={disabled || undefined}
          disabled={disabled}
          render={<AttachmentTrigger className="cursor-zoom-in focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />}
        />
      )}
      {children}
      {!coverOnly && <DialogTrigger
        aria-label={label}
        title={label}
        render={<Button type="button" variant="secondary" size="icon-xs" className={triggerClassName} disabled={disabled} />}
      >
        <Maximize2 aria-hidden="true" />
      </DialogTrigger>}
      <DialogContent
        ref={setPopup}
        overlayProps={{ ref: backdrop, className: 'image-lightbox-backdrop' }}
        showCloseButton={false}
        data-image-lightbox=""
        className="w-fit min-w-0 max-w-[calc(100%-var(--spacing)*8)] sm:max-w-[min(var(--container-5xl),calc(100%-var(--spacing)*8))] motion-reduce:animate-none!"
      >
        <div data-image-origin-chrome className="flex min-w-0 items-center justify-between gap-3">
          <DialogTitle className="min-w-0 truncate" title={name}>{name}</DialogTitle>
          <DialogClose
            aria-label="关闭大图"
            title="关闭大图"
            render={<Button type="button" variant="ghost" size="icon-sm" className="shrink-0" />}
          >
            <X aria-hidden="true" />
          </DialogClose>
        </div>
        <img src={src} alt={name} className="block max-h-[75dvh] max-w-full place-self-center rounded-md object-contain" />
      </DialogContent>
    </Dialog>
  );
}
