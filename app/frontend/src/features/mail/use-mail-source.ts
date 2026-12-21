import { useEffect, useRef, useState } from 'react';
import { notify } from '@/components/common/notifications';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';

const previewLimit = 256 * 1024;

export interface MailSourceData {
  kind: string;
  blob: Blob;
}

interface MailSourceWithTitle extends MailSourceData {
  title: string;
}

interface MailSourceState {
  open: boolean;
  loading?: boolean;
  source?: MailSourceWithTitle;
  content?: string;
  trimmed?: boolean;
  error?: string;
}

const closed: MailSourceState = { open: false };

export type ReadMailSourceFn = (signal: AbortSignal) => Promise<MailSourceData>;

export function useMailSource() {
  const [state, setState] = useState<MailSourceState>(closed);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  function save({ blob, kind, title }: MailSourceWithTitle): void {
    const filename = (title || 'mail').replace(/[\\/:*?"<>|\p{Cc}]+/gu, '_').slice(0, 80);
    const extension = kind === 'message' ? 'eml' : kind === 'mime' ? 'mime' : 'txt';
    downloadAttachmentBlob(blob, (filename || 'mail') + '.' + extension);
  }

  async function load(
    read: ReadMailSourceFn,
    title: string,
    download: boolean = false,
  ): Promise<void> {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState(download ? closed : { open: true, loading: true });
    try {
      const source: MailSourceWithTitle = { title, ...(await read(controller.signal)) };
      if (controller.signal.aborted) return;
      if (download) {
        save(source);
        if (source.kind === 'mime') notify.info({ source: 'mail', title: '邮箱服务只提供 MIME 内容，已保存为 .mime。' });
        return;
      }
      const trimmed = source.blob.size > previewLimit;
      const content = await source.blob.slice(0, previewLimit).text();
      if (!controller.signal.aborted) setState({ open: true, source, content, trimmed });
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      const message =
        error instanceof Error && error.message ? error.message : '暂时无法读取邮件原文。';
      if (download) notify.error({ source: 'mail', title: message });
      else setState({ open: true, error: message });
    }
  }

  return {
    open: (read: ReadMailSourceFn, title: string) => load(read, title),
    download: (read: ReadMailSourceFn, title: string) => load(read, title, true),
    modal: {
      rawOpen: state.open,
      rawLoading: state.loading,
      rawContent: state.content,
      rawError: state.error,
      rawKind: state.source?.kind,
      rawTrimmed: state.trimmed,
      onCloseRaw: () => {
        active.current?.abort();
        setState(closed);
      },
      onDownloadRaw: state.source ? () => state.source && save(state.source) : undefined,
    },
  };
}

export function readMailPreview(message: {
  name?: string | null;
  subject?: string | null;
  body?: string | null;
  snippet?: string | null;
} | null | undefined): Promise<MailSourceData> {
  const content = [message?.name || message?.subject, message?.body || message?.snippet]
    .filter(Boolean)
    .join('\n\n');
  return Promise.resolve({ kind: 'preview', blob: new Blob([content], { type: 'text/plain' }) });
}
