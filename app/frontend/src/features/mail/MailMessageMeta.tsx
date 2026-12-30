import { useEffect, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  CheckCheck,
  Download,
  FolderDown,
  FolderOpen,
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
  automaticMailAttachmentIds,
  loadDesignThumbnail,
  loadMailAttachmentImage,
  loadMailAttachmentPreview,
  manualPreviewLimit,
  mailAttachmentPreview,
  usesDerivedDesignThumbnail,
  type MailAttachmentLoader,
  type MailThumbnailLoader,
  type ProviderAttachmentEntry,
} from './mail-attachment-preview';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { downloadLocalAttachment, type LocalMailAttachmentEntry } from './mail-local-attachments';
import { DateTimeText } from '@/components/common/datetime';
import { formatDateTime, parseDateTime, useDateTimeState } from '@/lib/datetime';
import { useMailTracking } from './useMailTracking';
import { Spinner } from '@/components/ui/spinner';
import { notify } from '@/components/common/notifications';
import type { MailExportAction } from './mail-thread-export';
import type { useMailTranslation } from './use-mail-translation';
import { mailListTimestamp, mailTimestamp, type MailTimestampInput } from './mail-time';

export interface MailFilesProps {
  files?: string[];
  localAttachments?: LocalMailAttachmentEntry[];
  providerAttachments?: ProviderAttachmentEntry[];
  loadAttachment?: MailAttachmentLoader;
  exportFiles?: (action: MailExportAction, signal: AbortSignal) => Promise<number>;
  loadThumbnail?: MailThumbnailLoader;
  isThumbnailCachedOriginal?: (id: string) => boolean;
  loadPdfPreview?: (id: string, signal: AbortSignal) => Promise<Blob>;
  pdfPreviewHref?: (id: string) => string;
  onRemove?: (filename: string, id?: string) => void;
  readOnly?: boolean;
  automaticPreviews?: boolean;
}

export function MailFiles({
  files,
  localAttachments = [],
  providerAttachments,
  exportFiles,
  loadAttachment,
  loadThumbnail,
  isThumbnailCachedOriginal,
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
        exportFiles={exportFiles}
        loadAttachment={loadAttachment}
        loadThumbnail={loadThumbnail}
        isThumbnailCachedOriginal={isThumbnailCachedOriginal}
        pdfPreviewHref={pdfPreviewHref}
        loadPdfPreview={loadPdfPreview}
        automaticPreviews={automaticPreviews}
      />
    );
  }
  return (
    <div className="mx-file-chips">
      {entries.map((entry, index) => {
        const { filename, id } = entry;
        const local = localAttachments.find(({ name }) => name === filename);
        const { kind, mime, directImage } = mailAttachmentPreview(entry);
        const pdfHref = id && kind === 'pdf' ? pdfPreviewHref?.(id) : undefined;
        return (
          <span key={id || filename + index}>
            <Paperclip className="size-4" aria-hidden="true" />
            {id && loadAttachment && directImage ? (
              <ImageLightbox
                name={filename}
                onDownloadOriginal={
                  kind === 'raster' ? undefined : () => void download(id, filename)
                }
                loadImage={(signal) => loadMailAttachmentImage(loadAttachment, id, kind, mime, signal)}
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
            {!readOnly && (
              <small>{local ? '本地' : providerAttachments?.length ? '原邮件' : '待上传'}</small>
            )}
            {onRemove && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`移除附件：${filename}`}
                onClick={() => onRemove(filename, id)}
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
  exportFiles,
  loadAttachment,
  loadThumbnail,
  isThumbnailCachedOriginal,
  pdfPreviewHref,
  loadPdfPreview,
  automaticPreviews,
}: {
  entries: ProviderAttachmentEntry[];
  exportFiles?: MailFilesProps['exportFiles'];
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  loadThumbnail?: MailFilesProps['loadThumbnail'];
  isThumbnailCachedOriginal?: MailFilesProps['isThumbnailCachedOriginal'];
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
  loadPdfPreview?: MailFilesProps['loadPdfPreview'];
  automaticPreviews: boolean;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  const [preview, setPreview] = useState<{ name: string; blob: Blob; imageId?: string } | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  useEffect(() => {
    if (!preview) return;
    const url = URL.createObjectURL(preview.blob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [preview]);
  function closePreview(open: boolean) {
    if (!open) { setPreview(null); setPreviewUrl(''); }
  }
  async function previewPdf(id: string, name: string, ai = false) {
    if ((!ai && !loadPdfPreview) || request.current || preview) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(id);
    setError('');
    try {
      let blob: Blob;
      if (ai) {
        const prepared = await loadMailAttachmentPreview(loadAttachment, id, 'ai', '', controller.signal);
        if (prepared.kind === 'image') {
          if (!controller.signal.aborted) setPreview({ name, blob: prepared.blob, imageId: id });
          return;
        }
        if (prepared.kind !== 'pdf-blob') throw new Error('此 AI 文件没有可预览的画板，请下载原件查看。');
        blob = prepared.blob;
      } else {
        blob = await loadPdfPreview!(id, controller.signal);
      }
      if (!controller.signal.aborted) setPreview({ name, blob });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法预览此 PDF。');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  const previewIds = automaticPreviews ? automaticMailAttachmentIds(entries) : null;
  const exactTotal = entries.every(({ byteSize }) => byteSize != null)
    ? entries.reduce((sum, entry) => sum + (entry.byteSize ?? 0), 0)
    : null;

  async function save(selection?: string | MailExportAction, name?: string) {
    if (request.current) return;
    const action = typeof selection === 'object' ? selection : undefined;
    const id = typeof selection === 'string' ? selection : undefined;
    const controller = new AbortController();
    request.current = controller;
    setBusy(action?.action === 'single' ? 'export-' + action.id : action?.action ?? id ?? 'all');
    setError('');
    try {
      if (action && exportFiles) {
        const count = await exportFiles(action, controller.signal);
        if (!controller.signal.aborted && action.action !== 'open') {
          notify.success({ title: `已保存 ${count} 个附件到会话文件夹` });
        }
      } else if (id) {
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
        <div className="flex flex-wrap items-center gap-1">
          {exportFiles && (
            <>
              <Button type="button" variant="ghost" size="xs" disabled={busy !== null}
                aria-busy={busy === 'thread' || undefined} onClick={() => void save({ action: 'thread' })}>
                {busy === 'thread' ? <Spinner aria-hidden="true" /> : <FolderDown aria-hidden="true" />}
                保存会话附件
              </Button>
              <Button type="button" variant="ghost" size="xs" disabled={busy !== null}
                aria-busy={busy === 'open' || undefined} onClick={() => void save({ action: 'open' })}>
                {busy === 'open' ? <Spinner aria-hidden="true" /> : <FolderOpen aria-hidden="true" />}
                打开文件夹
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={exportFiles ? undefined : "h-auto gap-1.5 px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"}
            aria-label="全部下载"
            onClick={() => void save()}
            disabled={busy !== null || entries.some(({ id }) => !id)}
            aria-busy={busy === 'all' || undefined}
          >
            {busy === 'all' ? <Spinner aria-hidden="true" /> : <Download aria-hidden="true" />}
            <span>全部下载</span>
          </Button>
        </div>
      </div>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,var(--spacing)*36),1fr))] gap-2">
        {entries.map((entry, index) => (
          <MailAttachmentTile
            key={entry.id ?? index}
            entry={entry}
            loadAttachment={loadAttachment}
            loadThumbnail={loadThumbnail}
            isThumbnailCachedOriginal={isThumbnailCachedOriginal}
            pdfPreviewHref={pdfPreviewHref}
            previewPdf={loadPdfPreview ? previewPdf : undefined}
            previewAi={(id, name) => previewPdf(id, name, true)}
            automaticPreviewAllowed={Boolean(entry.id && previewIds?.has(entry.id))}
            busy={busy}
            exportFile={exportFiles ? (id) => void save({ action: 'single', id }) : undefined}
            save={save}
          />
        ))}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {preview?.imageId ? (
        <ImageLightbox
          open
          onOpenChange={closePreview}
          src={previewUrl || undefined}
          name={preview.name}
          onDownloadOriginal={() => void save(preview.imageId, preview.name)}
        />
      ) : preview && (
        <Dialog open onOpenChange={closePreview}>
          <DialogContent className="w-[min(92vw,68rem)] sm:max-w-none">
            <DialogHeader><DialogTitle className="truncate">{preview.name}</DialogTitle></DialogHeader>
            {previewUrl && <iframe title={preview.name} src={previewUrl} referrerPolicy="no-referrer" className="h-[72vh] w-full border-0" />}
            <Button type="button" variant="outline" className="justify-self-end"
              onClick={() => downloadAttachmentBlob(preview.blob, preview.name)}>
              下载原件
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

function MailAttachmentTile({
  entry,
  loadAttachment,
  loadThumbnail,
  isThumbnailCachedOriginal,
  pdfPreviewHref,
  previewPdf,
  previewAi,
  automaticPreviewAllowed,
  exportFile,
  busy,
  save,
}: {
  entry: ProviderAttachmentEntry;
  loadAttachment: NonNullable<MailFilesProps['loadAttachment']>;
  loadThumbnail?: MailFilesProps['loadThumbnail'];
  isThumbnailCachedOriginal?: MailFilesProps['isThumbnailCachedOriginal'];
  pdfPreviewHref?: MailFilesProps['pdfPreviewHref'];
  previewPdf?: (id: string, filename: string) => Promise<void>;
  previewAi: (id: string, filename: string) => Promise<void>;
  automaticPreviewAllowed: boolean;
  exportFile?: (id: string) => void;
  busy: string | null;
  save: (id: string, filename: string) => Promise<void>;
}) {
  const { id, filename, byteSize } = entry;
  const media = useRef<HTMLDivElement | null>(null);
  const loader = useRef({ loadAttachment, loadThumbnail });
  const { mime: previewType, kind: previewKind, directImage, thumbnailBytes } = mailAttachmentPreview(entry);
  const supportsServerThumb =
    previewKind === 'raster' &&
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(previewType);
  const usesThumbEndpoint = Boolean(loadThumbnail && supportsServerThumb);
  useEffect(() => {
    loader.current = { loadAttachment, loadThumbnail };
  }, [loadAttachment, loadThumbnail]);
  const pdfHref = id && previewKind === 'pdf' ? pdfPreviewHref?.(id) : undefined;
  // Automatic previews use a shared queue and stricter batch budget;
  // larger originals remain independently downloadable.
  const derivedOnly = usesDerivedDesignThumbnail(previewKind);
  const automaticPreview = automaticPreviewAllowed && thumbnailBytes !== null &&
    (!derivedOnly || Boolean(loadThumbnail));
  const [thumb, setThumb] = useState<{ url: string; blob: Blob; badge?: string; isThumbnail?: boolean } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const thumbUrlRef = useRef<string | undefined>(undefined);
  const loadedIdentityRef = useRef(false);

  useEffect(() => {
    loadedIdentityRef.current = false;
    if (thumbUrlRef.current) {
      URL.revokeObjectURL(thumbUrlRef.current);
      thumbUrlRef.current = undefined;
    }
    setThumb(null);
    setUnavailable(false);
    return () => {
      if (thumbUrlRef.current) {
        URL.revokeObjectURL(thumbUrlRef.current);
        thumbUrlRef.current = undefined;
      }
    };
  }, [id, thumbnailBytes, previewKind, previewType]);

  useEffect(() => {
    if (loadedIdentityRef.current || !automaticPreview || thumbnailBytes === null || !id || !media.current) return;
    const controller = new AbortController();
    const load = () => {
      void queueMailPreview(controller.signal, () => {
        const { loadAttachment: loadOriginal, loadThumbnail: loadThumb } = loader.current;
        const signal = controller.signal;
        if (derivedOnly) {
          return loadThumb
            ? loadDesignThumbnail(loadThumb, id, previewKind, signal, thumbnailBytes)
            : Promise.resolve({ kind: 'unsupported' } as const);
        }
        const load: MailAttachmentLoader = usesThumbEndpoint && loadThumb
          ? (id, signal, maxBytes) => loadThumb(id, signal, maxBytes ?? thumbnailBytes, false)
          : loadOriginal;
        return loadMailAttachmentPreview(load, id, previewKind, previewType, signal, thumbnailBytes);
      }).then(
        (prepared) => {
          if (controller.signal.aborted) return;
          loadedIdentityRef.current = true;
          if (prepared.kind === 'image') {
            const url = URL.createObjectURL(prepared.blob);
            thumbUrlRef.current = url;
            const isFullOriginal = Boolean(isThumbnailCachedOriginal?.(id));
            setThumb({
              blob: prepared.blob,
              url,
              badge: prepared.badge,
              isThumbnail: derivedOnly || (usesThumbEndpoint && !isFullOriginal),
            });
          } else {
            setUnavailable(true);
          }
        },
        () => {
          if (!controller.signal.aborted) setUnavailable(true);
        },
      );
    };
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
    };
  }, [automaticPreview, derivedOnly, id, thumbnailBytes, previewKind, previewType, usesThumbEndpoint]);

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
        {thumb?.badge ? (
          <span className="pointer-events-none absolute top-1.5 left-1.5 rounded bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shadow-xs backdrop-blur-xs">
            {thumb.badge}
          </span>
        ) : null}
        {id && directImage && (
          <ImageLightbox
            name={filename}
            originRef={media}
            onDownloadOriginal={previewKind === 'raster' ? undefined : () => void save(id, filename)}
            loadImage={(signal) =>
              loadMailAttachmentImage(
                loadAttachment,
                id,
                previewKind,
                previewType,
                signal,
                thumb?.isThumbnail ? undefined : thumb?.blob,
              )
            }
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
        {id && previewKind === 'ai' && (byteSize ?? 0) <= manualPreviewLimit && (
          <AttachmentTrigger
            type="button"
            className="cursor-zoom-in"
            disabled={busy !== null}
            aria-label={`预览 AI 画板：${filename}`}
            onClick={() => void previewAi(id, filename)}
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
            {exportFile && (
              <ActionTooltip label="保存到会话文件夹" trigger={
                <AttachmentAction
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={`保存到会话文件夹：${filename}`}
                  aria-busy={busy === 'export-' + id || undefined}
                  disabled={busy !== null}
                  onClick={() => exportFile(id)}
                >
                  {busy === 'export-' + id ? <Spinner aria-hidden="true" /> : <FolderDown aria-hidden="true" />}
                </AttachmentAction>
              } />
            )}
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
  detailMode?: 'date' | 'detail' | 'full';
}

export function MailDate({
  message,
  list = false,
  compactOnNarrow = false,
  detailMode,
}: MailDateProps) {
  if (list || detailMode) {
    const { dateTime } = mailListTimestamp(message);
    return dateTime ? (
      <DateTimeText
        value={dateTime}
        mode={detailMode ?? 'compact'}
        className={detailMode === 'full' ? 'whitespace-normal' : undefined}
      />
    ) : null;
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
  const hasError = Boolean(translation.error && !translation.shown);
  const label = translation.busy
    ? '正在翻译邮件正文'
    : hasError
      ? `${translation.error} 点击重试`
      : translation.shown
        ? '显示原文'
        : '显示译文';
  const handleClick = () => {
    if (hasError) {
      if (translation.canRefresh) {
        translation.refresh();
      } else {
        translation.retry();
      }
      return;
    }
    translation.toggle();
  };
  return (
    <span className="mx-translate-control">
      <ActionTooltip
        label={label}
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-state={hasError ? 'error' : undefined}
            className={
              hasError
                ? 'mx-detail-action mx-thread-action mx-privacy-trigger text-destructive'
                : 'mx-detail-action mx-thread-action mx-privacy-trigger'
            }
            aria-label={label}
            aria-pressed={translation.shown}
            aria-busy={translation.busy || undefined}
            aria-controls={controls}
            onClick={handleClick}
          >
            <Languages className="size-3" aria-hidden="true" />
          </Button>
        }
      />
      <span
        className="mx-translate-dots"
        data-active={translation.busy ? 'true' : 'false'}
        aria-hidden="true"
      >
        <span className="mx-translate-dot" />
        <span className="mx-translate-dot" />
        <span className="mx-translate-dot" />
      </span>
      <span className="sr-only" role="status" aria-live="polite">
        {translation.busy ? '正在翻译邮件正文，原文仍可查看' : hasError ? translation.error : ''}
      </span>
    </span>
  );
}

interface TrackingProps {
  tracking?: 'opened' | 'pending' | string | null;
  openedAt?: string | null;
  showLabel?: boolean;
  account?: string;
  receiptRef?: string;
}

export function MailOpenTrackingIndicator(props: TrackingProps) {
  if (props.tracking !== 'pending' && props.tracking !== 'opened' && !props.receiptRef) return null;
  return <TrackingStatus {...props} />;
}

function TrackingStatus({ tracking, openedAt, showLabel, account = '', receiptRef = '' }: TrackingProps) {
  const { prefs } = useDateTimeState();
  const { opened, pending, at, element } = useMailTracking(account, receiptRef, tracking, openedAt);
  if (!opened && !pending) return <span ref={element} aria-hidden="true" className="sr-only" />;
  const parsed = opened && at ? parseDateTime(at, prefs) : null;
  const tooltipLabel = opened
    ? parsed?.hasTime ? `${parsed.dateKey} ${formatDateTime(parsed.date, 'time', prefs)} 已打开` : '已打开'
    : '已发送，尚未检测到图片加载';
  const statusText = opened ? '已打开' : '未打开';
  return (
    <ActionTooltip
      label={tooltipLabel}
      trigger={
        <span
          ref={element}
          data-mail-tracking={opened ? 'opened' : 'pending'}
          aria-description={opened ? '检测到图片加载，不代表对方已阅读' : undefined}
          role="img"
          aria-label={tooltipLabel}
          className={
            opened
              ? 'inline-flex h-6 items-center gap-1 leading-none text-(--unread-dot-base)'
              : 'inline-flex h-6 items-center gap-1 leading-none text-(--color-text-subtle)'
          }
        >
          <CheckCheck className="size-3.5 shrink-0" aria-hidden="true" />
          {showLabel && <span className="leading-none">{statusText}</span>}
        </span>
      }
    />
  );
}
