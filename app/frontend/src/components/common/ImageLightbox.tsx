import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import './image-origin-motion.css';
import { Download, Maximize2 } from 'lucide-react';
import { AttachmentTrigger } from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';

function visibleRect(element: HTMLElement | null): DOMRect | null {
  if (!element?.isConnected) return null;
  const rect = element.getBoundingClientRect();
  return rect.width &&
    rect.height &&
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight
    ? rect
    : null;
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
function useImageOriginMotion(originRef?: RefObject<HTMLElement | null>) {
  const popup = useRef<HTMLElement | null>(null);
  const resting = useRef<DOMRect | null>(null);
  const frame = useRef<number | null>(null);
  const setPopup = useCallback(
    (node: HTMLElement | null) => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      popup.current = node;
      resting.current = null;
      if (!node || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      if (!visibleRect(originRef?.current ?? null)) return;
      // The dialog needs a layout pass after its portal is mounted.
      node.dataset.imageOrigin = 'measure';
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        const source = visibleRect(originRef?.current ?? null);
        const target = visibleRect(node);
        if (!source || !target || !node.hasAttribute('data-open')) {
          delete node.dataset.imageOrigin;
          return;
        }
        resting.current = target;
        project(node, source, target);
        node.dataset.imageOrigin = 'ready';
      });
    },
    [originRef],
  );

  function onOpenChange(open: boolean) {
    if (open || !popup.current) return;
    const node = popup.current;
    const source = visibleRect(originRef?.current ?? null);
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

export interface ImageLightboxProps {
  src?: string;
  loadImage?: (signal: AbortSignal) => Promise<Blob>;
  onDownloadOriginal?: () => void;
  name: string;
  disabled?: boolean;
  originRef?: RefObject<HTMLElement | null>;
  trigger?: ReactElement;
  cover?: boolean;
  coverOnly?: boolean;
  triggerClassName?: string;
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function ImageLightbox({
  src,
  loadImage,
  onDownloadOriginal,
  name,
  disabled,
  originRef,
  trigger,
  cover = false,
  coverOnly = false,
  triggerClassName,
  children,
  open: controlledOpen,
  onOpenChange: onControlledChange,
}: ImageLightboxProps) {
  const { setPopup, onOpenChange } = useImageOriginMotion(originRef);
  const backdrop = useRef<HTMLDivElement | null>(null);
  const request = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  const [loaded, setLoaded] = useState<{ url: string; blob: Blob } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(
    () => () => {
      request.current?.abort();
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    },
    [],
  );
  const label = '放大 ' + name;
  function clearImage() {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
    setLoaded(null);
    setFailed(false);
  }
  function change(open: boolean) {
    request.current?.abort();
    request.current = null;
    if (open && loadImage) {
      clearImage();
      const controller = new AbortController();
      request.current = controller;
      void loadImage(controller.signal).then(
        (blob) => {
          if (controller.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          objectUrl.current = url;
          setLoaded({ url, blob });
        },
        () => {
          if (!controller.signal.aborted) setFailed(true);
        },
      );
    }
    if (!open && backdrop.current) {
      const opacity = getComputedStyle(backdrop.current).opacity;
      backdrop.current.style.setProperty('--image-lightbox-close-opacity', opacity);
    }
    onOpenChange(open);
    onControlledChange?.(open);
  }
  const image = loaded?.url ?? src;
  return (
    <Dialog
      open={controlledOpen}
      onOpenChange={change}
      onOpenChangeComplete={(open: boolean) => {
        if (!open && loadImage) clearImage();
      }}
    >
      {trigger && <DialogTrigger render={trigger} disabled={disabled} />}
      {!trigger && (cover || coverOnly) && (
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
      {!trigger && !coverOnly && controlledOpen === undefined && (
        <DialogTrigger
          aria-label={label}
          title={label}
          render={
            <Button
              type="button"
              variant="secondary"
              size="icon-xs"
              className={triggerClassName}
              disabled={disabled}
            />
          }
        >
          <Maximize2 aria-hidden="true" />
        </DialogTrigger>
      )}
      <DialogContent
        ref={setPopup}
        overlayProps={{ ref: backdrop, className: 'image-lightbox-backdrop' }}
        closeLabel="关闭大图"
        data-image-lightbox=""
        className="w-fit min-w-0 max-w-[calc(100%-var(--spacing)*8)] sm:max-w-[min(var(--container-5xl),calc(100%-var(--spacing)*8))] motion-reduce:animate-none!"
      >
        <DialogHeader data-image-origin-chrome="" className="flex-row items-center justify-between">
          <DialogTitle className="truncate" title={name}>
            {name}
          </DialogTitle>
          {(loaded || onDownloadOriginal) && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={onDownloadOriginal ? '下载原文件' : '下载原图'}
              title={onDownloadOriginal ? '下载原文件' : '下载原图'}
              onClick={() => {
                if (onDownloadOriginal) {
                  onDownloadOriginal();
                } else if (loaded) {
                  downloadAttachmentBlob(loaded.blob, name);
                }
              }}
            >
              <Download aria-hidden="true" />
            </Button>
          )}
        </DialogHeader>
        {loadImage && failed ? (
          <p role="status" className="text-muted-foreground">
            无法预览这张图片。
          </p>
        ) : image ? (
          <img
            src={image}
            alt={name}
            onError={loadImage ? () => setFailed(true) : undefined}
            className="block max-h-[75dvh] max-w-full place-self-center rounded-md object-contain"
          />
        ) : (
          <span role="status" className="flex items-center gap-2 text-muted-foreground">
            <Spinner aria-hidden="true" className="size-4" />
            正在加载图片…
          </span>
        )}
      </DialogContent>
    </Dialog>
  );
}
