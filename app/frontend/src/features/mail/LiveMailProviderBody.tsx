import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { isDesktopRuntime } from '@/lib/platform';
import { readMailInlineImage, readMailAttachment, mailPdfPreviewHref, readMailPdfPreview } from '@/services/integrations/mail';
import type { MailAttachmentMeta } from '@/services/http-client';
import { Button } from '@/components/ui/button';
import type { MailThreadReaderMessage } from './MailThreadReader';
import { MailReaderDocument } from './MailReaderDocument';
import { queueMailInlineImage } from './mail-preview-queue';
import { MailFiles } from './MailMessageMeta';
import { mailBodyQuery, previousMailReaderBody, transientMailReadError } from './mail-read-queries';
import { MailState, MailLoading, MailReadError } from './live-mail-workspace-shared';

export interface LiveReaderMessageExtra extends MailThreadReaderMessage {
  sent?: boolean | null;
  bodyMissing?: boolean;
  bodyRevision?: string | null;
  inlineIds?: string[];
  attachments?: MailAttachmentMeta[];
  originalThreadId?: string | null;
  conversationId?: string | null;
  localInlineImages?: Record<string, string>;
}

export function LiveProviderBody({
  scope,
  account,
  thread,
  message,
  remoteImages,
  blockTrackers,
  translationText,
  active,
}: {
  scope: string;
  account: string;
  thread: string;
  message: LiveReaderMessageExtra;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  translationText?: string | null;
  active: boolean;
}) {
  const isOptimistic = message.id.startsWith('optimistic:');
  const bodyOptions = mailBodyQuery(scope, account, thread, message.id, message.bodyRevision ?? null);
  const bodyQuery = useQuery({
    ...bodyOptions,
    enabled: active && !isOptimistic && message.bodyMissing === true,
  });
  const bodyFallback = !bodyQuery.data && transientMailReadError(bodyQuery.error) &&
    (bodyQuery.isPending || bodyQuery.isError) ? previousMailReaderBody(bodyOptions.queryKey) : undefined;
  const loaded = !isOptimistic && message.bodyMissing ? bodyQuery.data ?? bodyFallback : undefined;
  const [inline, setInline] = useState<Record<string, string | null>>({});
  const resolvedInline = useRef<Record<string, string | null>>({});
  const inlineBytes = useRef(0);
  const inlineJobs = useRef(new Map<string, AbortController>());
  const [inlineDemand, setInlineDemand] = useState<readonly string[]>([]);
  const updateInlineDemand = useCallback((ids: readonly string[]) => {
    setInlineDemand((previous) => previous.length === ids.length && previous.every((id, i) => id === ids[i])
      ? previous : ids);
  }, []);
  const html = loaded?.body ?? message.html ?? '';
  const readerInline = useMemo(() => {
    if (!message.localInlineImages) return inline;
    return { ...message.localInlineImages, ...Object.fromEntries(
      Object.entries(inline).filter(([cid, data]) => data !== null || !message.localInlineImages?.[cid]),
    ) };
  }, [inline, message.localInlineImages]);
  const mediaEnabled = active;
  useEffect(() => () => {
    for (const job of inlineJobs.current.values()) job.abort();
    inlineJobs.current.clear();
  }, []);
  useEffect(() => {
    const desired = new Set(mediaEnabled ? inlineDemand : []);
    for (const [cid, job] of inlineJobs.current) {
      if (desired.has(cid)) continue;
      job.abort();
      inlineJobs.current.delete(cid);
    }
    for (const cid of desired) {
      if (inlineJobs.current.has(cid) || Object.hasOwn(resolvedInline.current, cid)) continue;
      const job = new AbortController();
      inlineJobs.current.set(cid, job);
      const save = (url: string | null) => {
        if (job.signal.aborted || inlineJobs.current.get(cid) !== job) return;
        // The aggregate data-URI budget applies when matching results arrive.
        const bounded = url && inlineBytes.current + url.length <= 12 * 1024 * 1024 ? url : null;
        inlineBytes.current += bounded?.length ?? 0;
        resolvedInline.current = { ...resolvedInline.current, [cid]: bounded };
        setInline(resolvedInline.current);
      };
      void queueMailInlineImage(job.signal, async () => {
        if (inlineBytes.current >= 12 * 1024 * 1024) return null;
        const result = await readMailInlineImage(account, thread, message.id, cid, job.signal) as { url?: unknown };
        return typeof result.url === 'string' ? result.url : null;
      }).then(save, () => save(null)).finally(() => {
        if (inlineJobs.current.get(cid) === job) inlineJobs.current.delete(cid);
      });
    }
  }, [account, thread, message.id, inlineDemand, mediaEnabled]);

  const attachments = (
    <MailFiles
      readOnly
      automaticPreviews={mediaEnabled && (!message.bodyMissing || Boolean(loaded && !loaded.bodyMissing))}
      files={loaded?.files ?? message.files}
      providerAttachments={loaded?.attachments ?? message.attachments}
      loadAttachment={(id, signal, maxBytes) => readMailAttachment(account, thread, message.id, id, signal, maxBytes)}
      pdfPreviewHref={isDesktopRuntime() ? undefined : (id) => mailPdfPreviewHref(account, thread, message.id, id)}
      loadPdfPreview={isDesktopRuntime() ? (id, signal) => readMailPdfPreview(account, thread, message.id, id, signal) : undefined}
    />
  );
  let body;
  if (message.bodyMissing && bodyQuery.isError &&
      (!loaded || !transientMailReadError(bodyQuery.error))) {
    body = <MailReadError error={bodyQuery.error} retry={() => void bodyQuery.refetch()} />;
  } else if (message.bodyMissing && !loaded) {
    body = <MailLoading />;
  } else if (loaded?.bodyMissing) {
    body = (
      <MailState
        title="此邮件正文暂不可用"
        description="该邮件的正文尚未缓存到本地，请联网后重试。"
        action={<Button type="button" variant="outline" onClick={() => void bodyQuery.refetch()}>重试</Button>}
      />
    );
  } else {
    body = (
      <>
      {bodyFallback && bodyQuery.isError && <MailReadError error={bodyQuery.error} retry={() => void bodyQuery.refetch()} />}
      <MailReaderDocument
        body={html}
        inlineImages={readerInline}
        snippet={loaded?.snippet || message.body}
        truncated={loaded?.truncated ?? message.truncated}
        remoteImages={remoteImages}
        sent={(loaded?.sent ?? message.sent) === true}
        inlineIds={loaded?.inlineIds ?? message.inlineIds}
        mediaEnabled={mediaEnabled}
        onInlineDemand={isOptimistic ? undefined : updateInlineDemand}
        blockTrackers={blockTrackers}
        translatedText={translationText}
      />
      </>
    );
  }
  return <>{body}{attachments}</>;
}
