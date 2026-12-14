import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';

const previewLimit = 256 * 1024;
const closed = { open: false };
export function useMailSource() {
  const [state, setState] = useState(closed);
  const active = useRef(null);
  useEffect(() => () => active.current?.abort(), []);

  function save({ blob, kind, title }) {
    const filename = (title || 'mail').replace(/[\\/:*?"<>|\p{Cc}]+/gu, '_').slice(0, 80);
    const extension = kind === 'message' ? 'eml' : kind === 'mime' ? 'mime' : 'txt';
    downloadAttachmentBlob(blob, (filename || 'mail') + '.' + extension);
  }

  async function load(read, title, download = false) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState(download ? closed : { open: true, loading: true });
    try {
      const source = { title, ...(await read(controller.signal)) };
      if (controller.signal.aborted) return;
      if (download) {
        save(source);
        if (source.kind === 'mime') toast.info('邮箱服务只提供 MIME 内容，已保存为 .mime。');
        return;
      }
      const trimmed = source.blob.size > previewLimit;
      const content = await source.blob.slice(0, previewLimit).text();
      if (!controller.signal.aborted) setState({ open: true, source, content, trimmed });
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error?.message || '暂时无法读取邮件原文。';
      if (download) toast.error(message);
      else setState({ open: true, error: message });
    }
  }

  return {
    open: (read, title) => load(read, title),
    download: (read, title) => load(read, title, true),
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
      onDownloadRaw: state.source ? () => save(state.source) : undefined,
    },
  };
}

export function readMailPreview(message) {
  const content = [message?.name || message?.subject, message?.body || message?.snippet]
    .filter(Boolean)
    .join('\n\n');
  return Promise.resolve({ kind: 'preview', blob: new Blob([content], { type: 'text/plain' }) });
}
