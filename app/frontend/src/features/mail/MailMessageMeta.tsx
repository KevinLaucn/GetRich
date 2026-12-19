import { useEffect, useId, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  CheckCheck,
  Download,
  File,
  FileText,
  Image,
  Languages,
  Paperclip,
  ScanEye,
  X,
} from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '@/components/ui/attachment';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { formatMailAttachmentSize, makeMailAttachmentZip } from './mail-attachment-download';
import { isPreviewableRasterImage } from '@/lib/image-preview';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { downloadLocalAttachment, type LocalMailAttachmentEntry } from './mail-local-attachments';
import { DateTimeText } from '@/components/common/datetime';
import { Spinner } from '@/components/ui/spinner';
import type { useMailTranslation } from './use-mail-translation';
import { mailListTimestamp, mailTimestamp, type MailTimestampInput } from './mail-time';

export interface ProviderAttachmentEntry {
  id?: string;
  filename: string;
  contentType?: string;
  byteSize?: number | null;
}

export interface MailFilesProps {
  files?: string[];
  localAttachments?: LocalMailAttachmentEntry[];
  providerAttachments?: ProviderAttachmentEntry[];
  loadAttachment?: (id: string, signal: AbortSignal) => Promise<Blob>;
  pdfPreviewHref?: (id: string) => string;
  onRemove?: (filename: string) => void;
  readOnly?: boolean;
}

export function MailFiles({
  files,
  localAttachments = [],
  providerAttachments,
  loadAttachment,
  pdfPreviewHref,
  onRemove,
  readOnly = false,
}: MailFilesProps) {
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const entries: ProviderAttachmentEntry[] = providerAttachments?.length
    ? providerAttachments
    : (files ?? []).map((filename) => ({ filename }));
  if (!entries.length) return null;

  async function download(id: string, filename: string) {
    if (!loadAttachment || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setDownloading(id);
    try {
      const blob = await loadAttachment(id, controller.signal);
      if (!controller.signal.aborted) downloadAttachmentBlob(blob, filename || '附件');
    } catch (reason: unknown) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error && reason.message ? reason.message : '无法下载附件。');
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setDownloading(null);
    }
  }
  if (readOnly && providerAttachments?.length && loadAttachment) {
    return (
      <MailAttachmentGallery
        entries={entries}
        loadAttachment={loadAttachment}
        pdfPreviewHref={pdfPreviewHref}
      />
    );
  }
  return (
    <div className="mx-file-chips">
      {entries.map(({ filename, id, contentType }, index) => {
        const local = localAttachments.find(({ name }) => name === filename);
        const pdfHref =
          id && contentType?.toLowerCase() === 'application/pdf' ? pdfPreviewHref?.(id) : undefined;
        return (
          <span key={id || filename + index}>
            <Paperclip className="size-4" aria-hidden="true" />
            {id && loadAttachment && contentType && isPreviewableRasterImage(contentType) ? (
              <ImageLightbox
                name={filename}
                loadImage={async (signal) => {
                  const file = await loadAttachment(id, signal);
                  return file.slice(0, file.size, contentType);
                }}
                trigger={
                  <WorkspaceAction
                    type="button"
                    className="mx-local-attachment cursor-zoom-in"
                    aria-label={`预览图片：${filename}`}
                  >
                    {filename}
                  </WorkspaceAction>
                }
              />
            ) : id && loadAttachment && pdfHref ? (
              <>
                <a
                  className="mx-local-attachment"
                  href={pdfHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`在新标签页预览 PDF：${filename}`}
                >
                  {filename}
                </a>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`下载附件：${filename}`}
                  title="下载附件"
                  aria-busy={downloading === id || undefined}
                  disabled={downloading !== null}
                  onClick={() => void download(id, filename)}
                >
                  <Download aria-hidden="true" />
                </Button>
              </>
            ) : id && loadAttachment ? (
              <WorkspaceAction
                type="button"
                className="mx-local-attachment"
                aria-label={`下载附件：${filename}`}
                aria-busy={downloading === id || undefined}
                disabled={downloading !== null}
                onClick={() => void download(id, filename)}
              >
                {filename}
              </WorkspaceAction>
            ) : local && !local.file ? (
              <WorkspaceAction
                type="button"
                className="mx-local-attachment"
                onClick={async () => {
                  setError('');
                  try {
                    await downloadLocalAttachment(local);
                  } catch {
                    setError('这个附件不在当前浏览器中。');
                  }
                }}
              >
                {filename}
              </WorkspaceAction>
            ) : (
              filename
            )}
            {!readOnly && <small>{local ? '本地' : '演示记录'}</small>}
            {onRemove && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`移除附件：${filename}`}
                onClick={() => onRemove(filename)}
              >
                <X className="size-3" aria-hidden="true" />
              </Button>
            )}
          </span>
        );
      })}
      {error && <p role="status">{error}</p>}
    </div>
  );
}

// Composition of installed attachment, separator and lightbox primitives for the reader.
function MailAttachmentGallery({
  entries,
  loadAttachment,
  pdfPreviewHref,
}: {
  entries: ProviderAttachmentEntry[];
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  const exactTotal = entries.every(({ byteSize }) => byteSize != null)
    ? entries.reduce((sum, entry) => sum + (entry.byteSize ?? 0), 0)
    : null;

  async function save(id?: string, name?: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(id ?? 'all');
    setError('');
    try {
      if (id) {
        const blob = await loadAttachment(id, controller.signal);
        if (!controller.signal.aborted) downloadAttachmentBlob(blob, name || '附件');
      } else {
        const zip = await makeMailAttachmentZip(entries, loadAttachment, controller.signal);
        if (!controller.signal.aborted) downloadAttachmentBlob(zip, '邮件附件.zip');
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : '无法下载附件。');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  return (
    <section
      className="mail-attachment-gallery mt-2 flex w-full flex-col items-stretch gap-2"
      aria-label="邮件附件"
    >
      <Separator className="bg-border/50" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Paperclip className="size-3.5" aria-hidden="true" />
          {entries.length} 个附件
          {exactTotal !== null ? ' · ' + formatMailAttachmentSize(exactTotal) : ''}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label="全部下载"
          onClick={() => void save()}
          disabled={busy !== null || entries.some(({ id }) => !id)}
          aria-busy={busy === 'all' || undefined}
        >
          {busy === 'all' ? <Spinner aria-hidden="true" /> : <Download aria-hidden="true" />}
          全部下载
        </Button>
      </div>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,var(--spacing)*36),1fr))] gap-2">
        {entries.map((entry, index) => (
          <MailAttachmentTile
            key={entry.id ?? index}
            entry={entry}
            loadAttachment={loadAttachment}
            pdfPreviewHref={pdfPreviewHref}
            busy={busy}
            save={save}
          />
        ))}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

function MailAttachmentTile({
  entry: { id, filename, byteSize, contentType },
  loadAttachment,
  pdfPreviewHref,
  busy,
  save,
}: {
  entry: ProviderAttachmentEntry;
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
  busy: string | null;
  save: (id: string, filename: string) => Promise<void>;
}) {
  const media = useRef<HTMLDivElement | null>(null);
  const loader = useRef(loadAttachment);
  useEffect(() => {
    loader.current = loadAttachment;
  }, [loadAttachment]);
  const previewType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const raster = Boolean(id && isPreviewableRasterImage(previewType));
  const pdfHref = id && previewType === 'application/pdf' ? pdfPreviewHref?.(id) : undefined;
  // Large originals remain available via the lightbox and download button, without prefetching.
  const automaticPreview =
    raster && byteSize != null && byteSize > 0 && byteSize <= 4 * 1024 * 1024;
  const [thumb, setThumb] = useState<{ url: string; blob: Blob } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!automaticPreview || !id || !media.current) return;
    const controller = new AbortController();
    let url: string | undefined;
    function load() {
      if (!id) return;
      void loader.current(id, controller.signal).then(
        (original) => {
          if (controller.signal.aborted) return;
          if (original.size > 4 * 1024 * 1024) {
            setUnavailable(true);
            return;
          }
          const blob = original.slice(0, original.size, previewType);
          url = URL.createObjectURL(blob);
          setThumb({ blob, url });
        },
        () => {
          if (!controller.signal.aborted) setUnavailable(true);
        },
      );
    }
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((records) => {
            if (controller.signal.aborted || !records.some(({ isIntersecting }) => isIntersecting))
              return;
            observer?.disconnect();
            load();
          });
    if (observer) observer.observe(media.current);
    else load();
    return () => {
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [automaticPreview, id, previewType]);

  return (
    <Attachment size="sm" className="w-full min-w-0 flex-col items-stretch gap-2">
      <AttachmentMedia className="w-full! aspect-[3/2]" ref={media}>
        {thumb && !unavailable ? (
          <img
            src={thumb.url}
            alt=""
            decoding="async"
            className="size-full object-contain"
            onError={() => setUnavailable(true)}
          />
        ) : automaticPreview && !unavailable ? (
          <Skeleton className="absolute inset-0" aria-hidden="true" />
        ) : raster ? (
          <Image aria-hidden="true" />
        ) : pdfHref ? (
          <FileText aria-hidden="true" />
        ) : (
          <File aria-hidden="true" />
        )}
        {id && raster && (
          <ImageLightbox
            name={filename}
            originRef={media}
            loadImage={async (signal) => {
              if (thumb && !unavailable) return thumb.blob;
              const file = await loadAttachment(id, signal);
              return file.slice(0, file.size, previewType);
            }}
            trigger={
              <AttachmentTrigger
                type="button"
                render={undefined}
                className="cursor-zoom-in"
                aria-label={`预览图片：${filename}`}
              />
            }
          />
        )}
        {pdfHref && (
          <AttachmentTrigger
            type={undefined}
            className={undefined}
            render={
              <a
                href={pdfHref}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`在新标签页预览 PDF：${filename}`}
              />
            }
          />
        )}
      </AttachmentMedia>
      <div className="flex min-w-0 items-end justify-between gap-1">
        <AttachmentContent className={undefined}>
          <AttachmentTitle className={undefined} title={filename}>
            {filename}
          </AttachmentTitle>
          <AttachmentDescription className={undefined}>
            {byteSize == null ? '大小未知' : formatMailAttachmentSize(byteSize)}
          </AttachmentDescription>
        </AttachmentContent>
        {id && (
          <AttachmentActions className={undefined}>
            <AttachmentAction
              type="button"
              size="icon-xs"
              variant="ghost"
              className={undefined}
              aria-label={`下载附件：${filename}`}
              title="下载附件"
              aria-busy={busy === id || undefined}
              disabled={busy !== null}
              onClick={() => void save(id, filename)}
            >
              {busy === id ? <Spinner aria-hidden="true" /> : <Download aria-hidden="true" />}
            </AttachmentAction>
          </AttachmentActions>
        )}
      </div>
    </Attachment>
  );
}

export interface MailDateProps {
  message: MailTimestampInput;
  list?: boolean;
  compactOnNarrow?: boolean;
  detailed?: boolean;
}

export function MailDate({
  message,
  list = false,
  compactOnNarrow = false,
  detailed = false,
}: MailDateProps) {
  if (list || detailed) {
    const { dateTime } = mailListTimestamp(message);
    return dateTime ? <DateTimeText value={dateTime} mode={list ? 'compact' : 'detail'} /> : null;
  }
  const { full, compact, dateTime } = mailTimestamp(message);
  if (!full) return null;
  return (
    <time dateTime={dateTime} aria-label={compactOnNarrow ? full : undefined}>
      {compactOnNarrow ? (
        <>
          <span className="mx-date-full" aria-hidden="true">
            {full}
          </span>
          <span className="mx-date-compact" aria-hidden="true">
            {compact}
          </span>
        </>
      ) : (
        full
      )}
    </time>
  );
}

export function MailTrackingBadge({ message }: { message: { direction?: string | null } }) {
  if (message.direction !== 'incoming') return null;
  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="mx-privacy-icon mx-privacy-trigger"
            aria-label="查看邮件追踪防护"
          />
        }
      >
        <ScanEye className="size-3" aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-50">
          <Popover.Popup
            initialFocus={false}
            finalFocus={false}
            className="mx-privacy-popover rounded-lg border border-border bg-popover p-3 text-sm text-popover-foreground shadow-md"
          >
            <Popover.Title className="font-medium">未加载邮件追踪像素</Popover.Title>
            <Popover.Description className="mt-1 text-xs text-muted-foreground">
              邮件以纯文本显示，不加载外部图片或追踪像素。当前是演示邮箱，不检测实际追踪器数量。
            </Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

type MailTranslationView = ReturnType<typeof useMailTranslation>;

export function MailTranslateButton({
  translation,
  controls,
}: {
  translation: MailTranslationView;
  controls: string;
}) {
  if (!translation.available) return null;
  const label = translation.shown ? '显示原文' : '显示译文';
  return (
    <ActionTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="mx-detail-action mx-thread-action mx-privacy-trigger"
          aria-label={label}
          aria-pressed={translation.shown}
          aria-controls={controls}
          onClick={translation.toggle}
        >
          <Languages className="size-3" aria-hidden="true" />
        </Button>
      }
    />
  );
}

export function MailTranslationBody({ text }: { text: string }) {
  // Provider output is text, not executable HTML or a modified original.
  return (
    <div aria-label="邮件译文" className="mx-provider-message" data-plain>
      {text}
    </div>
  );
}

export function MailTranslationFeedback({ translation }: { translation: MailTranslationView }) {
  if (!translation.available || !translation.shown) return null;
  if (!translation.busy && !translation.error && !translation.canRetry) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
      {translation.busy && (
        <small role="status" className="inline-flex items-center gap-2">
          {translation.watchPending && <Spinner aria-hidden="true" />}
          {translation.watchPending ? '正在翻译，原文仍可查看。' : '翻译仍在后台处理。'}
        </small>
      )}
      {translation.error && <small role="alert">{translation.error}</small>}
      {translation.canRefresh && (
        <Button type="button" size="xs" variant="ghost" onClick={translation.refresh}>
          查看翻译进度
        </Button>
      )}
      {translation.canRetry && (
        <Button type="button" size="xs" variant="ghost" onClick={translation.retry}>
          {translation.translatedText ? '重新翻译' : '重试翻译'}
        </Button>
      )}
    </div>
  );
}

export function MailOpenTrackingIndicator({
  tracking,
}: {
  tracking?: 'opened' | 'pending' | string | null;
}) {
  const gradientId = useId();
  if (tracking !== 'pending' && tracking !== 'opened') return null;
  const opened = tracking === 'opened';
  const label = opened
    ? '检测到图片加载（已打开），不代表对方已阅读'
    : '已发送，尚未检测到图片加载';
  return (
    <ActionTooltip
      label={label}
      trigger={
        <span
          data-mail-tracking={tracking}
          role="img"
          aria-label={label}
          className={
            opened ? 'inline-flex items-center' : 'inline-flex items-center text-muted-foreground'
          }
        >
          {opened && (
            <svg width="0" height="0" className="absolute" aria-hidden="true">
              <defs>
                <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="rgb(var(--wash-red))" />
                  <stop offset="22%" stopColor="rgb(var(--wash-yellow))" />
                  <stop offset="45%" stopColor="rgb(var(--wash-green))" />
                  <stop offset="72%" stopColor="rgb(var(--wash-cyan))" />
                  <stop offset="100%" stopColor="rgb(var(--wash-violet))" />
                </linearGradient>
              </defs>
            </svg>
          )}
          <CheckCheck
            className="size-3.5"
            style={opened ? { stroke: `url(#${gradientId})` } : undefined}
            aria-hidden="true"
          />
        </span>
      }
    />
  );
}
