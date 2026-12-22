import { useEffect, useId, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  CheckCheck,
  Download,
  Languages,
  Paperclip,
  ScanEye,
  X,
} from 'lucide-react';
import { FileType, getFileType } from '@/components/reui/file-type';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { queueMailPreview } from './mail-preview-queue';
import { afterMailReaderPaint } from './mail-reader-paint';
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
import {
  classifyAttachmentPreview,
  prepareAttachmentPreview,
} from '@/lib/image-preview';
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
  loadAttachment?: (id: string, signal: AbortSignal, maxBytes?: number) => Promise<Blob>;
  loadPdfPreview?: (id: string, signal: AbortSignal) => Promise<Blob>;
  pdfPreviewHref?: (id: string) => string;
  onRemove?: (filename: string) => void;
  readOnly?: boolean;
  automaticPreviews?: boolean;
}

export function MailFiles({
  files,
  localAttachments = [],
  providerAttachments,
  loadAttachment,
  pdfPreviewHref,
  loadPdfPreview,
  onRemove,
  readOnly = false,
  automaticPreviews = true,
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
        loadPdfPreview={loadPdfPreview}
        automaticPreviews={automaticPreviews}
      />
    );
  }
  return (
    <div className="mx-file-chips">
      {entries.map(({ filename, id, contentType }, index) => {
        const local = localAttachments.find(({ name }) => name === filename);
        const chipKind = classifyAttachmentPreview(contentType, filename);
        const chipMime = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
        const canPreviewChip =
          Boolean(id && loadAttachment) &&
          (chipKind === 'raster' ||
            chipKind === 'svg' ||
            chipKind === 'tiff' ||
            chipKind === 'eps' ||
            chipKind === 'psd');
        const pdfHref =
          id && chipKind === 'pdf' ? pdfPreviewHref?.(id) : undefined;
        return (
          <span key={id || filename + index}>
            <Paperclip className="size-4" aria-hidden="true" />
            {id && loadAttachment && canPreviewChip ? (
              <ImageLightbox
                name={filename}
                onDownloadOriginal={
                  chipKind === 'raster' ? undefined : () => void download(id, filename)
                }
                loadImage={async (signal) => {
                  const file = await loadAttachment(id, signal);
                  const prepared = await prepareAttachmentPreview(file, chipKind, chipMime);
                  if (prepared.kind === 'image') return prepared.blob;
                  throw new Error('不支持直接预览该格式');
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
  loadPdfPreview,
  automaticPreviews,
}: {
  entries: ProviderAttachmentEntry[];
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
  loadPdfPreview?: MailFilesProps['loadPdfPreview'];
  automaticPreviews: boolean;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  const [pdf, setPdf] = useState<{ name: string; blob: Blob } | null>(null);
  const [pdfUrl, setPdfUrl] = useState('');
  useEffect(() => {
    if (!pdf) return;
    const url = URL.createObjectURL(pdf.blob);
    setPdfUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pdf]);
  async function previewPdf(id: string, name: string) {
    if (!loadPdfPreview || request.current || pdf) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(id);
    setError('');
    try {
      const blob = await loadPdfPreview(id, controller.signal);
      if (!controller.signal.aborted) setPdf({ name, blob });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法预览此 PDF。');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  let automaticBytes = 12 * 1024 * 1024;
  const previewIds = new Set<string>();
  for (const entry of entries) {
    const kind = classifyAttachmentPreview(entry.contentType, entry.filename);
    if (
      previewIds.size < 8 && entry.id && entry.byteSize && entry.byteSize > 0 &&
      entry.byteSize <= Math.min(automaticBytes, previewByteLimit(kind)) &&
      kind !== 'pdf' && kind !== 'other'
    ) {
      previewIds.add(entry.id);
      automaticBytes -= entry.byteSize;
    }
  }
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
        <p className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
          <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {entries.length} 个附件
            {exactTotal !== null ? ' · ' + formatMailAttachmentSize(exactTotal) : ''}
          </span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-auto gap-1.5 px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"
          aria-label="全部下载"
          onClick={() => void save()}
          disabled={busy !== null || entries.some(({ id }) => !id)}
          aria-busy={busy === 'all' || undefined}
        >
          {busy === 'all' ? <Spinner aria-hidden="true" /> : <Download aria-hidden="true" />}
          <span>全部下载</span>
        </Button>
      </div>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,var(--spacing)*36),1fr))] gap-2">
        {entries.map((entry, index) => (
          <MailAttachmentTile
            key={entry.id ?? index}
            entry={entry}
            loadAttachment={loadAttachment}
            pdfPreviewHref={pdfPreviewHref}
            previewPdf={loadPdfPreview ? previewPdf : undefined}
            automaticPreviewAllowed={automaticPreviews && Boolean(entry.id && previewIds.has(entry.id))}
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
      {pdf && (
        <Dialog open onOpenChange={(open: boolean) => {
          if (!open) { setPdf(null); setPdfUrl(''); }
        }}>
          <DialogContent className="w-[min(92vw,68rem)] sm:max-w-none">
            <DialogHeader><DialogTitle className="truncate">{pdf.name}</DialogTitle></DialogHeader>
            {pdfUrl && <iframe title={pdf.name} src={pdfUrl} referrerPolicy="no-referrer" className="h-[72vh] w-full border-0" />}
            <Button type="button" variant="outline" className="justify-self-end"
              onClick={() => downloadAttachmentBlob(pdf.blob, pdf.name)}>
              下载 PDF
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

function previewByteLimit(kind: ReturnType<typeof classifyAttachmentPreview>) {
  return (kind === 'raster' ? 4 : kind === 'svg' ? 1 : 8) * 1024 * 1024;
}

function MailAttachmentTile({
  entry: { id, filename, byteSize, contentType },
  loadAttachment,
  pdfPreviewHref,
  previewPdf,
  automaticPreviewAllowed,
  busy,
  save,
}: {
  entry: ProviderAttachmentEntry;
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
  previewPdf?: (id: string, filename: string) => Promise<void>;
  automaticPreviewAllowed: boolean;
  busy: string | null;
  save: (id: string, filename: string) => Promise<void>;
}) {
  const media = useRef<HTMLDivElement | null>(null);
  const loader = useRef(loadAttachment);
  useEffect(() => {
    loader.current = loadAttachment;
  }, [loadAttachment]);
  const previewType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const previewKind = classifyAttachmentPreview(previewType, filename);
  const isImageLike =
    Boolean(id) &&
    (previewKind === 'raster' ||
      previewKind === 'svg' ||
      previewKind === 'tiff' ||
      previewKind === 'eps' ||
      previewKind === 'psd' ||
      previewKind === 'ai');
  const maxPreviewBytes = Math.min(previewByteLimit(previewKind), byteSize || Infinity);
  const pdfHref = id && previewKind === 'pdf' ? pdfPreviewHref?.(id) : undefined;
  // Automatic previews use a shared queue and stricter batch budget;
  // larger originals remain independently downloadable.
  const automaticPreview = isImageLike && automaticPreviewAllowed;
  const [thumb, setThumb] = useState<{ url: string; blob: Blob; badge?: string } | null>(null);
  const [aiPdfBlob, setAiPdfBlob] = useState<Blob | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    setThumb(null);
    setAiPdfBlob(null);
    setUnavailable(false);
    if (!automaticPreview || !id || !media.current) return;
    const controller = new AbortController();
    let url: string | undefined;
    function load() {
      if (!id) return;
      void queueMailPreview(controller.signal, async () => {
        const original = await loader.current(id, controller.signal, maxPreviewBytes);
        controller.signal.throwIfAborted();
        return prepareAttachmentPreview(original, previewKind, previewType, controller.signal);
      }).then(
        (prepared) => {
          if (controller.signal.aborted) return;
          if (prepared.kind === 'image') {
            url = URL.createObjectURL(prepared.blob);
            setThumb({ blob: prepared.blob, url, badge: prepared.badge });
          } else if (prepared.kind === 'pdf-blob') {
            setAiPdfBlob(prepared.blob);
            setUnavailable(true);
          } else {
            setUnavailable(true);
          }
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
    const stopPaint = afterMailReaderPaint(() => {
      if (controller.signal.aborted || !media.current) return;
      if (observer) observer.observe(media.current);
      else load();
    });
    return () => {
      stopPaint();
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [automaticPreview, id, maxPreviewBytes, previewKind, previewType]);

  const designBadge =
    previewKind === 'svg' ||
    previewKind === 'eps' ||
    previewKind === 'ai' ||
    previewKind === 'psd' ||
    previewKind === 'tiff'
      ? previewKind.toUpperCase()
      : null;

  function openPdfBlobInNewTab(blob: Blob) {
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  return (
    <Attachment
      size="sm"
      className="w-full min-w-0 flex-col flex-nowrap items-stretch gap-2 overflow-hidden p-2"
    >
      <AttachmentMedia className="w-full! aspect-[3/2] bg-muted/60" ref={media}>
        {thumb ? (
          <img
            src={thumb.url}
            alt=""
            decoding="async"
            className="size-full object-contain dark:bg-foreground/90"
            onError={() => {
              setThumb(null);
              setUnavailable(true);
            }}
          />
        ) : automaticPreview && !unavailable ? (
          <Skeleton className="absolute inset-0" aria-hidden="true" />
        ) : (
          <FileType
            type={getFileType(filename || previewType || 'file')}
            variant="outline"
            size="lg"
            aria-hidden="true"
          />
        )}
        {designBadge && thumb ? (
          <span className="pointer-events-none absolute top-1.5 left-1.5 rounded bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shadow-xs backdrop-blur-xs">
            {designBadge}
          </span>
        ) : null}
        {id && isImageLike && (thumb || previewKind !== 'ai') && !aiPdfBlob && (
          <ImageLightbox
            name={filename}
            originRef={media}
            onDownloadOriginal={previewKind === 'raster' ? undefined : () => void save(id, filename)}
            loadImage={async (signal) => {
              if (thumb) return thumb.blob;
              const original = await loadAttachment(id, signal, 16 * 1024 * 1024);
              const prepared = await prepareAttachmentPreview(original, previewKind, previewType, signal);
              if (prepared.kind === 'image') return prepared.blob;
              throw new Error('不支持直接预览该格式');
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
        {aiPdfBlob && (
          <AttachmentTrigger
            type="button"
            className="cursor-pointer"
            aria-label={`在新标签页预览 AI 画板：${filename}`}
            onClick={() => openPdfBlobInNewTab(aiPdfBlob)}
            render={undefined}
          />
        )}
        {id && previewKind === 'pdf' && previewPdf && (
          <AttachmentTrigger
            type="button"
            className="cursor-pointer"
            disabled={busy !== null}
            aria-label={`预览 PDF：${filename}`}
            onClick={() => void previewPdf(id, filename)}
            render={undefined}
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
      <div className="flex w-full min-w-0 items-center justify-between gap-1.5 overflow-hidden">
        <AttachmentContent className="min-w-0 flex-1 overflow-hidden px-0! py-0!">
          <AttachmentTitle className="block w-full truncate text-xs" title={filename}>
            {filename}
          </AttachmentTitle>
          <AttachmentDescription className="block w-full truncate text-xs">
            {byteSize == null ? '大小未知' : formatMailAttachmentSize(byteSize)}
          </AttachmentDescription>
        </AttachmentContent>
        {id && (
          <AttachmentActions className="relative! top-auto! right-auto! shrink-0">
            <AttachmentAction
              type="button"
              size="icon-xs"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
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
  openedAt: _openedAt,
  showLabel = false,
}: {
  tracking?: 'opened' | 'pending' | string | null;
  openedAt?: string | null;
  showLabel?: boolean;
}) {
  const gradientId = useId();
  if (tracking !== 'pending' && tracking !== 'opened') return null;
  const opened = tracking === 'opened';
  const tooltipLabel = opened
    ? '检测到图片加载（已打开），不代表对方已阅读'
    : '已发送，尚未检测到图片加载';
  const statusText = opened ? '已打开' : '未打开';
  return (
    <ActionTooltip
      label={tooltipLabel}
      trigger={
        <span
          data-mail-tracking={tracking}
          role="img"
          aria-label={tooltipLabel}
          className={
            opened
              ? 'inline-flex items-center gap-1'
              : 'inline-flex items-center gap-1 text-muted-foreground'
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
            className="size-3.5 shrink-0"
            style={opened ? { stroke: `url(#${gradientId})` } : undefined}
            aria-hidden="true"
          />
          {showLabel && (
            <span
              className={
                opened ? 'text-xs leading-none text-primary' : 'text-xs leading-none'
              }
            >
              {statusText}
            </span>
          )}
        </span>
      }
    />
  );
}
