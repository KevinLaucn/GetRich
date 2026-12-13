import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { CheckCheck, Languages, Paperclip, ScanEye, X } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Popover as ReuiPopover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { mailDetailedTimestamp, mailListDate, mailTimestamp } from './mail-time';
import { downloadLocalAttachment } from './mail-local-attachments';
import { scheduledFolder } from './mail-schedule';
import { ActionTooltip } from '@/components/common/ActionTooltip';

export function MailFiles({ files, localAttachments = [], onRemove, readOnly = false }) {
  const [error, setError] = useState('');
  if (!files?.length) return null;
  return (
    <div className="mx-file-chips">
      {files.map((filename, index) => {
        const local = localAttachments.find(({ name }) => name === filename);
        return (
          <span key={filename + index}>
            <Paperclip className="size-4" aria-hidden="true" />
            {local && !local.file ? (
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

export function MailDate({ message, listBucket, compactOnNarrow = false, detailed = false }) {
  if (detailed) {
    const { text, dateTime } = mailDetailedTimestamp(message);
    return text ? <time dateTime={dateTime}>{text}</time> : null;
  }
  const { full, compact, dateTime } = mailTimestamp(message);
  if (!full) return null;
  if (listBucket) {
    return (
      <time dateTime={dateTime} aria-label={full}>
        {mailListDate(message, listBucket)}
      </time>
    );
  }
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

export function MailTrackingBadge({ message }) {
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
          <Popover.Popup className="mx-privacy-popover rounded-lg border border-border bg-popover p-3 text-sm text-popover-foreground shadow-md">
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

export function MailTranslateButton({ message }) {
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

export function MailOpenTrackingButton({ message }) {
  if (message.direction !== 'outgoing' || ['草稿', scheduledFolder].includes(message.folder)) {
    return null;
  }
  return (
    <ReuiPopover>
      <ActionTooltip
        label="邮件跟踪未启用"
        side="bottom"
        wrapTrigger
        trigger={
          <PopoverTrigger
            className={buttonVariants({
              variant: 'ghost',
              size: 'xs',
              className:
                'mx-detail-action mx-thread-action mx-privacy-trigger mx-open-tracking ps-1 pe-0',
            })}
            aria-label="邮件跟踪：未启用"
          >
            <CheckCheck className="size-3.5" aria-hidden="true" />
            <span className="hidden font-normal sm:inline">未启用</span>
          </PopoverTrigger>
        }
      />
      <PopoverContent align="end" className="max-w-[calc(100vw-2rem)]">
        <PopoverHeader>
          <PopoverTitle>邮件跟踪未启用</PopoverTitle>
          <PopoverDescription>
            目前是演示邮箱，没有添加跟踪像素，也没有真实打开记录。
          </PopoverDescription>
        </PopoverHeader>
      </PopoverContent>
    </ReuiPopover>
  );
}
