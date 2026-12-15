import React, { useEffect, useRef, useState } from 'react';
import { Progress } from '@base-ui/react/progress';
import { Download, File, Image, X } from 'lucide-react';
import {
  Attachment, AttachmentAction, AttachmentActions, AttachmentContent,
  AttachmentDescription, AttachmentMedia, AttachmentTitle,
} from '@/components/ui/attachment';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { ChatImageLightbox } from './ChatImageLightbox';
import { cn } from 'cn';
import {
  canPreviewChatImage,
  chatAttachmentStore,
  maxChatFileBytes,
  type ChatAttachmentEntry,
} from './chat-attachments';

const bytesFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

function formatSize(bytes: number): string {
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
    if (!canPreviewChatImage(entry.type) || entry.size > maxChatFileBytes) return;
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
  }, [entry.id, entry.file, entry.type, entry.size, trackProgress]);
  return preview?.id === entry.id ? preview : null;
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
  const preview = useAttachmentImage(entry, compact);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = preview?.src && preview.src !== failedSrc ? preview.src : null;
  const [error, setError] = useState(false);
  async function download() {
    setError(false);
    try {
      await chatAttachmentStore.downloadLocalAttachment(entry);
    } catch {
      setError(true);
    }
  }
  if (src && !draft) {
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
            onError={() => setFailedSrc(src)}
          />
          <ChatImageLightbox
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
          </ChatImageLightbox>
        </BubbleContent>
        {error && <span role="status">找不到本地文件</span>}
      </Bubble>
    );
  }

  return (
    <Attachment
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
          value={preview?.src ? 100 : preview?.progress ?? 0}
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
        {src ? (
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
            {error ? '找不到本地文件' : formatSize(entry.size)}
          </AttachmentDescription>
        )}
      </AttachmentContent>
      {compact && src && (
        <ChatImageLightbox src={src} name={entry.name} originRef={thumbnail} coverOnly disabled={disabled} />
      )}
      <AttachmentActions className={undefined}>
        <AttachmentAction
          type="button"
          variant="ghost"
          size={undefined}
          className={undefined}
          disabled={disabled}
          aria-label={(draft ? '移除 ' : '下载 ') + entry.name}
          onClick={draft ? () => onRemove?.(entry.id) : download}
        >
          {draft ? <X aria-hidden="true" /> : <Download aria-hidden="true" />}
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  );
}
