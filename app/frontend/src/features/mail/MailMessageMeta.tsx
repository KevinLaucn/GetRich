import { useEffect, useId, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { CheckCheck, Download, Languages, Paperclip, ScanEye, X } from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Popover as ReuiPopover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { isPreviewableRasterImage } from '@/lib/image-preview';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { downloadLocalAttachment, type LocalMailAttachmentEntry } from './mail-local-attachments';
import { DateTimeText } from '@/components/common/datetime';
import { mailListTimestamp, mailTimestamp, type MailTimestampInput } from './mail-time';

export interface ProviderAttachmentEntry {
  id?: string;
  filename: string;
  contentType?: string;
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
  return (
    <div className="mx-file-chips">
      {entries.map(({ filename, id, contentType }, index) => {
        const local = localAttachments.find(({ name }) => name === filename);
        const pdfHref = id && contentType?.toLowerCase() === 'application/pdf' ? pdfPreviewHref?.(id) : undefined;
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
                  <WorkspaceAction type="button" className="mx-local-attachment cursor-zoom-in" aria-label={`预览图片：${filename}`}>
                    {filename}
                  </WorkspaceAction>
                }
              />
            ) : id && loadAttachment && pdfHref ? (
              <>
                <a className="mx-local-attachment" href={pdfHref} target="_blank" rel="noopener noreferrer"
                  aria-label={`在新标签页预览 PDF：${filename}`}>
                  {filename}
                </a>
                <Button type="button" variant="ghost" size="icon-xs"
                  aria-label={`下载附件：${filename}`} title="下载附件"
                  aria-busy={downloading === id || undefined}
                  disabled={downloading !== null}
                  onClick={() => void download(id, filename)}>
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

export function MailTrackingBadge({
  message,
}: {
  message: { direction?: string | null };
}) {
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

export function MailTranslateButton({
  message,
}: {
  message: { body?: string | null; folder?: string; translationZh?: string | null };
}) {
  if (!message.body?.trim() || message.folder === '草稿') return null;
  const translation = message.translationZh;
  return (
    <ReuiPopover>
      <ActionTooltip
        label="翻译成中文"
        side="bottom"
        wrapTrigger
        trigger={
          <PopoverTrigger
            className={buttonVariants({
              variant: 'ghost',
              size: 'icon-xs',
              className: 'mx-detail-action mx-thread-action mx-privacy-trigger',
            })}
            aria-label="翻译成中文"
          >
            <Languages className="size-3" aria-hidden="true" />
          </PopoverTrigger>
        }
      />
      <PopoverContent align="end" className="max-w-[calc(100vw-2rem)]">
        <PopoverHeader>
          <PopoverTitle>中文翻译</PopoverTitle>
          <PopoverDescription>
            {translation
              ? '本地演示译文 · 原邮件保持不变'
              : '尚未连接翻译服务，此邮件没有本地译文。'}
          </PopoverDescription>
        </PopoverHeader>
        {translation && <div className="whitespace-pre-wrap">{translation}</div>}
      </PopoverContent>
    </ReuiPopover>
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
