import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Progress } from '@base-ui/react/progress';
import { Download, Eye, File, Image, X } from 'lucide-react';
import {
  Attachment, AttachmentAction, AttachmentActions, AttachmentContent,
  AttachmentDescription, AttachmentMedia, AttachmentTitle,
} from '@/components/ui/attachment';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { getMemoryCacheScope } from '@/lib/query-client';
import { createImageQueue } from '@/lib/image-queue';
import { discardChatImage, readChatImage, rememberChatImage } from './chat-image-snapshots';
import { downloadChatAttachment } from '@/services/chat';
import { cn } from 'cn';
import {
  canPreviewChatImage,
  chatAttachmentStore,
  maxChatFileBytes,
  type ChatAttachmentEntry,
} from './chat-attachments';

const bytesFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  return bytes >= 1024 * 1024
    ? bytesFormat.format(bytes / (1024 * 1024)) + ' MB'
    : bytesFormat.format(bytes / 1024) + ' KB';
}

interface AttachmentPreviewState {
  id: string;
  src?: string;
  failed?: boolean;
  progress?: number;
}

function useAttachmentImage(
  entry: ChatAttachmentEntry,
  trackProgress: boolean,
): AttachmentPreviewState | null {
  const [preview, setPreview] = useState<AttachmentPreviewState | null>(null);
  useEffect(() => {
    if (entry.remote || !canPreviewChatImage(entry.type) || entry.size > maxChatFileBytes) return;
    let cancelled = false;
    const reader = new FileReader();
    reader.onload = () => {
      if (!cancelled) {
        setPreview({
          id: entry.id,
          src: typeof reader.result === 'string' ? reader.result : undefined,
        });
      }
    };
    const failed = () => {
      if (!cancelled) setPreview({ id: entry.id, failed: true });
    };
    reader.onerror = failed;
    if (trackProgress) reader.onprogress = ({ lengthComputable, loaded, total }) => {
      if (!cancelled && lengthComputable && total > 0) {
        setPreview({ id: entry.id, progress: Math.min(99, Math.round(loaded / total * 100)) });
      }
    };
    (async () => {
      try {
        const blob = entry.file ?? await chatAttachmentStore.readLocalAttachment(entry);
        // Keep executable SVG and HTML out of the preview path.
        if (!cancelled && canPreviewChatImage(blob.type) && blob.size <= maxChatFileBytes)
          reader.readAsDataURL(blob);
        else failed();
      } catch {
        failed();
      }
    })();
    return () => {
      cancelled = true;
      if (reader.readyState === FileReader.LOADING) reader.abort();
    };
  }, [entry.id, entry.file, entry.type, entry.size, entry.remote, trackProgress]);
  return preview?.id === entry.id ? preview : null;
}

// Keep scrollback from starting a full history page of R2 reads at once.
const queuePreview = createImageQueue(2);

function useRemotePreview(entry: ChatAttachmentEntry, opened: boolean, denied: boolean) {
  const card = useRef<HTMLDivElement>(null);
  const image = canPreviewChatImage(entry.type);
  const { id, connectionId, authGeneration, configurationRevision } = entry.remote ?? {};
  const [preview, setPreview] = useState<{
    key: string; blob?: Blob; src?: string; text?: string; failed?: boolean;
  }>();
  const scope = getMemoryCacheScope();
  const key = JSON.stringify([scope, connectionId, authGeneration, configurationRevision, id]);
  const source = image ? entry.previewSource : undefined;
  useEffect(() => {
    if (denied) {
      setPreview(undefined);
      return;
    }
    if ((!image && !opened) || !id || !connectionId || !authGeneration || !configurationRevision) return;
    const controller = new AbortController();
    let src: string | undefined;
    const load = async () => {
      if (controller.signal.aborted) return;
      try {
        const cached = readChatImage(source, key);
        const blob = cached ?? (await queuePreview(controller.signal, () =>
          downloadChatAttachment({ id, connectionId, authGeneration, configurationRevision }, controller.signal), opened)).blob;
        if (controller.signal.aborted || scope !== getMemoryCacheScope()) return;
        if (blob.type === 'text/plain') {
          const text = await blob.slice(0, 4096).text();
          if (!controller.signal.aborted) setPreview({ key, blob, text: text + (blob.size > 4096 ? '…' : '') });
        } else if (canPreviewChatImage(blob.type) || /^(video|audio)\//.test(blob.type)) {
          if (source && !cached && canPreviewChatImage(blob.type)) rememberChatImage(source, key, blob);
          src = URL.createObjectURL(blob);
          setPreview({ key, blob, src });
        } else {
          setPreview({ key, blob, failed: true });
        }
      } catch {
        if (!controller.signal.aborted) setPreview({ key, failed: true });
      }
    };
    let observer: IntersectionObserver | undefined;
    if (image && card.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(([item]) => {
        if (item.isIntersecting) {
          observer?.disconnect();
          load();
        }
      });
      observer.observe(card.current);
    } else load();
    return () => {
      observer?.disconnect();
      controller.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [id, connectionId, authGeneration, configurationRevision, image, opened, key, denied, source, scope]);
  return { card, remote: !denied && preview?.key === key ? preview : undefined };
}

export interface ChatAttachmentProps {
  entry: ChatAttachmentEntry;
  onRemove?: (id: string) => void;
  disabled?: boolean;
  className?: string;
  align?: 'start' | 'end';
}

export function ChatAttachment({
  entry,
  onRemove,
  disabled = false,
  className,
  align = 'start',
}: ChatAttachmentProps) {
  const thumbnail = useRef<HTMLImageElement | null>(null);
  const image = canPreviewChatImage(entry.type);
  const draft = !!onRemove;
  const compact = draft && !!entry.pasted;
  const local = useAttachmentImage(entry, compact);
  const [opened, setOpened] = useState(false);
  const [denied, setDenied] = useState(false);
  const { card, remote } = useRemotePreview(entry, opened, denied);
  const preview = entry.remote ? remote : local;
  const unavailable = entry.remote && !entry.remote.id;
  const canOpen = !!entry.remote?.id && /^(video\/|audio\/|text\/plain)/.test(entry.type);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = preview?.src && preview.src !== failedSrc ? preview.src : null;
  const [error, setError] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => transfer.current?.abort(), []);
  const errorText = entry.remote ? '附件暂不可用，请刷新后重试' : '找不到本地文件';
  async function download() {
    if (transfer.current) return;
    setError(false);
    const controller = new AbortController();
    transfer.current = controller;
    const scope = getMemoryCacheScope();
    try {
      if (entry.remote) {
        // A withdrawal or a new grant can invalidate an already visible preview.
        const { blob, suffix } = await downloadChatAttachment(entry.remote, controller.signal);
        if (controller.signal.aborted || scope !== getMemoryCacheScope()) return;
        setDenied(false);
        downloadAttachmentBlob(blob, (entry.name.replace(/\.[^.]*$/, '') || '附件') + '.' + suffix);
      } else await chatAttachmentStore.downloadLocalAttachment(entry);
    } catch (failure) {
      if (controller.signal.aborted || scope !== getMemoryCacheScope()) return;
      if (entry.remote && [401, 403, 404, 409].includes((failure as { status?: number })?.status ?? 0)) {
        discardChatImage(entry.previewSource);
        setDenied(true);
        setOpened(false);
      }
      setError(true);
    } finally {
      transfer.current = null;
    }
  }
  if (src && !draft && (!remote || canPreviewChatImage(remote.blob?.type ?? ''))) {
    return (
      <Bubble align={align} variant={align === 'end' ? 'tinted' : 'muted'} className="max-w-[min(100%,var(--container-sm))]" data-chat-image="">
        <BubbleContent className="relative p-2" render={undefined}>
          <img
            ref={thumbnail}
            src={src}
            alt={entry.name}
            loading="lazy"
            decoding="async"
            className="block h-auto w-auto max-h-[65dvh] max-w-full rounded-md object-contain"
            onError={() => { discardChatImage(entry.previewSource); setFailedSrc(src); }}
          />
          <ImageLightbox
            src={src}
            name={entry.name}
            disabled={disabled}
            originRef={thumbnail}
            cover
            triggerClassName="absolute end-3 top-3 z-20"
          >
            <AttachmentAction
              type="button"
              variant="secondary"
              size={undefined}
              className="absolute end-10 top-3 z-20"
              aria-label={'下载 ' + entry.name}
              onClick={download}
            >
              <Download aria-hidden="true" />
            </AttachmentAction>
          </ImageLightbox>
        </BubbleContent>
        {error && <span role="status">{errorText}</span>}
      </Bubble>
    );
  }

  const size = entry.size || remote?.blob?.size;
  const playable = src && remote?.blob && /^(video|audio)\//.test(remote.blob.type);
  return (
    <>
      {playable && (remote.blob?.type === 'video/mp4'
        ? <video className="max-h-[65dvh] max-w-full rounded-md" playsInline controls preload="metadata"
            src={src} aria-label={entry.name} onError={() => setFailedSrc(src)} />
        : <audio className="max-w-full" controls preload="metadata" src={src}
            aria-label={entry.name} onError={() => setFailedSrc(src)} />)}
      {remote?.text && <Bubble align={align} variant="muted" className="max-w-xs">
        <BubbleContent className="whitespace-pre-wrap break-words" render={undefined}>{remote.text}</BubbleContent>
      </Bubble>}
      <Attachment
        ref={card}
        size={compact ? 'xs' : 'sm'}
        className={cn(
          compact ? 'w-fit min-w-0 max-w-[min(100%,var(--container-xs))] flex-nowrap rounded-full py-0.5! gap-y-0' :
            'w-full max-w-xs min-w-0 flex-nowrap',
          className,
        )}
        state={error ? 'error' : draft && !compact ? 'idle' : 'done'}
      >
        {compact && image && !preview?.failed && (
          <Progress.Root
            aria-label={'读取 ' + entry.name}
            aria-hidden={preview?.src ? true : undefined}
            value={preview?.src ? 100 : local?.progress ?? 0}
            className={cn(
              'pointer-events-none absolute inset-0 overflow-hidden rounded-full',
              preview?.src && 'motion-safe:animate-out motion-safe:fade-out-0 motion-safe:fill-mode-forwards motion-safe:duration-(--motion-glide-fade-duration) motion-reduce:hidden',
            )}
          >
            <Progress.Track className="h-full">
              <Progress.Indicator className="bg-muted motion-safe:transition-[width] motion-safe:duration-(--motion-glide-fade-duration)" />
            </Progress.Track>
          </Progress.Root>
        )}
        <AttachmentMedia
          className={compact ? 'rounded-full!' : undefined}
          variant={src ? 'image' : 'icon'}
        >
          {src && !playable ? (
            <img
              ref={thumbnail}
              src={src}
              alt={entry.name}
              loading="lazy"
              decoding="async"
              onError={() => setFailedSrc(src)}
            />
          ) :
            image ? <Image aria-hidden="true" /> : <File aria-hidden="true" />}
        </AttachmentMedia>
        <AttachmentContent className={compact ? 'relative flex-none shrink' : undefined}>
          <AttachmentTitle className={undefined} title={compact ? entry.name : undefined}>{entry.name}</AttachmentTitle>
          {!compact && (
            <AttachmentDescription className={undefined} role={error ? 'status' : undefined}>
              {unavailable ? '当前附件无法读取' : error ? errorText :
                remote?.failed || failedSrc ? '无法预览，可尝试下载' :
                (opened || (image && entry.remote)) && !remote ? '读取中…' :
                size ? formatSize(size) : '附件'}
            </AttachmentDescription>
          )}
        </AttachmentContent>
        {compact && src && (
          <ImageLightbox src={src} name={entry.name} originRef={thumbnail} coverOnly disabled={disabled} />
        )}
        <AttachmentActions className={undefined}>
          {canOpen && !opened && <AttachmentAction type="button" variant="ghost" size={undefined}
            className={undefined} aria-label={'预览 ' + entry.name} onClick={() => {
              setError(false);
              setDenied(false);
              setOpened(true);
            }}>
            <Eye aria-hidden="true" />
          </AttachmentAction>}
          <AttachmentAction
            type="button"
            variant="ghost"
            size={undefined}
            className={undefined}
            disabled={disabled || unavailable}
            aria-label={(draft ? '移除 ' : '下载 ') + entry.name}
            onClick={draft ? () => onRemove?.(entry.id) : download}
          >
            {draft ? <X aria-hidden="true" /> : <Download aria-hidden="true" />}
          </AttachmentAction>
        </AttachmentActions>
      </Attachment>
    </>
  );
}
