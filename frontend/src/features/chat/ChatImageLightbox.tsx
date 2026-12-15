import { dialogDismissBinding, shortcutHint } from '@/lib/shortcuts/bindings';
import { useCallback, useRef, type ReactNode, type RefObject } from 'react';
import './image-origin-motion.css';
import { Maximize2, X } from 'lucide-react';
import { AttachmentTrigger } from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

function visibleRect(element: HTMLElement | null): DOMRect | null {
  if (!element?.isConnected) return null;
  const rect = element.getBoundingClientRect();
  return rect.width && rect.height && rect.right > 0 && rect.bottom > 0 &&
    rect.left < window.innerWidth && rect.top < window.innerHeight ? rect : null;
}

function project(popup: HTMLElement, source: DOMRect, target: DOMRect) {
  const x = source.left + source.width / 2 - target.left - target.width / 2;
  const y = source.top + source.height / 2 - target.top - target.height / 2;
  popup.style.setProperty(
    '--image-origin-transform',
    `translate(${x}px, ${y}px) scale(${source.width / target.width}, ${source.height / target.height})`,
  );
}

/** Measure the two real layout boxes; CSS handles movement and Base UI handles the modal lifecycle. */
function useImageOriginMotion(originRef: RefObject<HTMLElement | null>) {
  const popup = useRef<HTMLElement | null>(null);
  const resting = useRef<DOMRect | null>(null);
  const frame = useRef<number | null>(null);
  const setPopup = useCallback((node: HTMLElement | null) => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    popup.current = node;
    resting.current = null;
    if (!node || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!visibleRect(originRef.current)) return;
    // The dialog needs a layout pass after its portal is mounted.
    node.dataset.imageOrigin = 'measure';
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const source = visibleRect(originRef.current);
      const target = visibleRect(node);
      if (!source || !target || !node.hasAttribute('data-open')) {
        delete node.dataset.imageOrigin;
        return;
      }
      resting.current = target;
      project(node, source, target);
      node.dataset.imageOrigin = 'ready';
    });
  }, [originRef]);

  function onOpenChange(open: boolean) {
    if (open || !popup.current) return;
    const node = popup.current;
    const source = visibleRect(originRef.current);
    if (!source || !resting.current || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      delete node.dataset.imageOrigin;
      return;
    }
    // When dismissed during the expansion, start from the current transform, without snapping.
    const style = getComputedStyle(node);
    const expanding = node.getAnimations().some(({ playState }) => playState === 'running');
    const current = expanding ? style.transform : 'none';
    const target = expanding ? resting.current : visibleRect(node);
    if (!target) return;
    node.style.setProperty('--image-origin-close-start', current);
    project(node, source, target);
    node.dataset.imageOrigin = 'closing';
  }

  return { setPopup, onOpenChange };
}

export interface ChatImageLightboxProps {
  src: string;
  name: string;
  disabled?: boolean;
  originRef: RefObject<HTMLElement | null>;
  cover?: boolean;
  coverOnly?: boolean;
  triggerClassName?: string;
  children?: ReactNode;
}

export function ChatImageLightbox({
  src,
  name,
  disabled,
  originRef,
  cover = false,
  coverOnly = false,
  triggerClassName,
  children,
}: ChatImageLightboxProps) {
  const { setPopup, onOpenChange } = useImageOriginMotion(originRef);
  const backdrop = useRef<HTMLDivElement | null>(null);
  const label = '放大 ' + name;
  function change(open: boolean) {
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
          render={
            <AttachmentTrigger
              type={undefined}
              className="cursor-zoom-in focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              render={undefined}
            />
          }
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
            title={`关闭大图（${shortcutHint(dialogDismissBinding)}）`}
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
