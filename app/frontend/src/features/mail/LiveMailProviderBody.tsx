import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import {
  readMailInlineImage,
  readMailMessage,
  readMailAttachmentWithVariant,
  mailPdfPreviewHref,
  readMailPdfPreview,
} from '@/services/integrations/mail';

function uint8ArrayToDataUrl(bytes: Uint8Array, mimeType: string): string {
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function detectImageMimeFromMagic(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return 'image/webp';
  }
  return 'image/png';
}
import { appQueryClient, getMemoryCacheScope, queryKeys } from '@/lib/query-client';
import type { MailAttachmentMeta } from '@/services/http-client';
import { Button } from '@/components/ui/button';
import type { MailThreadReaderMessage } from './MailThreadReader';
import { MailReaderDocument } from './MailReaderDocument';
import { queueMailInlineImage } from './mail-preview-queue';
import { MailFiles } from './MailMessageMeta';
import { exportMailFiles, type ThreadExportContext } from './mail-thread-export';
import { mailBodyQuery, mailComposeOriginalQuery, previousMailReaderBody, transientMailReadError } from './mail-read-queries';
import { MailState, MailLoading, MailReadError } from './live-mail-workspace-shared';

export interface LiveReaderMessageExtra extends MailThreadReaderMessage {
  sent?: boolean | null;
  bodyMissing?: boolean;
  bodyRevision?: string | null;
  inlineIds?: string[];
  inlineAssetRefs?: Array<{
    cid: string;
    assetRef: string;
    sourceRevision: string;
    authGeneration?: number;
  }>;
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
  exportContext,
  remoteImages,
  blockTrackers,
  translationText,
  active,
}: {
  scope: string;
  account: string;
  thread: string;
  message: LiveReaderMessageExtra;
  exportContext?: ThreadExportContext;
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
  const previewLoaded = !isOptimistic && message.bodyMissing ? bodyQuery.data ?? bodyFallback : undefined;
  const [originalRequested, setOriginalRequested] = useState(false);
  const originalQuery = useQuery({
    ...mailComposeOriginalQuery(scope, account, thread, message.id, message.bodyRevision ?? null),
    enabled: active && !isOptimistic && originalRequested,
  });
  const original = originalRequested && originalQuery.isSuccess && !originalQuery.data.bodyMissing
    ? originalQuery.data : undefined;
  const loaded = original ?? previewLoaded;
  const needsOriginal = (previewLoaded?.truncated ?? message.truncated) === true && !isOptimistic;
  const originalRead = needsOriginal ? {
    pending: originalRequested && originalQuery.isFetching,
    failed: originalRequested && (originalQuery.isError || originalQuery.data?.bodyMissing === true),
    resolved: Boolean(original),
    request: () => {
      if (originalRequested) void originalQuery.refetch();
      else setOriginalRequested(true);
    },
  } : undefined;
  const [inline, setInline] = useState<Record<string, string | null>>({});
  const resolvedInline = useRef<Record<string, string | null>>({});
  const inlineBytes = useRef(0);
  const inlineJobs = useRef(new Map<string, AbortController>());
  const inlineRetries = useRef(new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>());
  const [retryEpoch, setRetryEpoch] = useState(0);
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
  const [documentVisible, setDocumentVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);
  const mediaEnabled = active && documentVisible;
  useEffect(() => () => {
    for (const job of inlineJobs.current.values()) job.abort();
    inlineJobs.current.clear();
    for (const retry of inlineRetries.current.values()) clearTimeout(retry.timer);
    inlineRetries.current.clear();
  }, []);
  const activeInlineAssetRefs = loaded?.inlineAssetRefs ?? message.inlineAssetRefs;
  useEffect(() => {
    if (!mediaEnabled) return;
    const resume = () => {
      for (const retry of inlineRetries.current.values()) clearTimeout(retry.timer);
      inlineRetries.current.clear();
      setInline(resolvedInline.current);
      setRetryEpoch(value => value + 1);
    };
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, [mediaEnabled]);
  useEffect(() => {
    const desired = new Set(mediaEnabled ? inlineDemand : []);
    for (const [cid, job] of inlineJobs.current) {
      if (desired.has(cid)) continue;
      job.abort();
      inlineJobs.current.delete(cid);
    }
    for (const [cid, retry] of inlineRetries.current) {
      if (desired.has(cid)) continue;
      clearTimeout(retry.timer);
      inlineRetries.current.delete(cid);
    }
    for (const cid of desired) {
      if (inlineJobs.current.has(cid) || Object.hasOwn(resolvedInline.current, cid) || (inlineRetries.current.get(cid)?.timer || (inlineRetries.current.get(cid)?.attempts ?? 0) > 3)) continue;
      const job = new AbortController();
      inlineJobs.current.set(cid, job);
      const save = (url: string | null) => {
        if (job.signal.aborted || inlineJobs.current.get(cid) !== job) return;
        // The aggregate data-URI budget applies when matching results arrive.
        const bounded = url && inlineBytes.current + url.length <= 12 * 1024 * 1024 ? url : null;
        inlineBytes.current += bounded?.length ?? 0;
        inlineRetries.current.delete(cid);
        resolvedInline.current = { ...resolvedInline.current, [cid]: bounded };
        setInline(resolvedInline.current);
      };
      void queueMailInlineImage(job.signal, async () => {
        if (inlineBytes.current >= 12 * 1024 * 1024) return null;
        const normalizedTarget = cid.trim().replace(/^<|>$/g, '');
        const matchingRefs = (activeInlineAssetRefs ?? []).filter(
          (item) => item.cid.trim().replace(/^<|>$/g, '') === normalizedTarget,
        );
        const caseInsensitiveRefs =
          matchingRefs.length > 0
            ? matchingRefs
            : (activeInlineAssetRefs ?? []).filter(
                (item) => item.cid.trim().replace(/^<|>$/g, '').toLowerCase() === normalizedTarget.toLowerCase(),
              );
        const uniqueAssetRefs = new Set(caseInsensitiveRefs.map((item) => item.assetRef));
        // Reject ambiguous multi-part CID matches; only use local cache when uniquely identified.
        const inlineMeta = uniqueAssetRefs.size === 1 ? caseInsensitiveRefs[0] : undefined;
        const inlineGen = inlineMeta?.authGeneration;
        if (isDesktopRuntime() && inlineMeta && typeof inlineGen === 'number' && inlineGen > 0) {
          try {
            const cached = await desktopPlatform.readAttachmentCache({
              mailbox: account,
              assetId: inlineMeta.assetRef,
              sourceRevision: inlineMeta.sourceRevision,
              variant: 'original',
              authGeneration: inlineGen,
            });
            if (job.signal.aborted) return null;
            if (cached && cached.byteLength > 0 && cached.byteLength <= 1024 * 1024) {
              return uint8ArrayToDataUrl(cached, detectImageMimeFromMagic(cached));
            }
          } catch {
            // Fall through to online read on local cache miss/error.
          }
        }
        const result = await readMailInlineImage(account, thread, message.id, cid, job.signal) as { url?: unknown };
        if (job.signal.aborted) return null;
        const url = typeof result.url === 'string' ? result.url : null;
        if (url && isDesktopRuntime() && inlineMeta && typeof inlineGen === 'number' && inlineGen > 0 && url.startsWith('data:')) {
          const comma = url.indexOf(',');
          const semi = url.indexOf(';');
          if (comma > 5 && semi > 5) {
            const mimeType = url.slice(5, semi);
            const raw = atob(url.slice(comma + 1));
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
            void desktopPlatform.writeAttachmentCache({
              mailbox: account,
              assetId: inlineMeta.assetRef,
              sourceRevision: inlineMeta.sourceRevision,
              variant: 'original',
              partKind: 'cid',
              messageId: message.id,
              authGeneration: inlineGen,
              mimeType,
              bytes,
            }).catch(() => {});
          }
        }
        return url;
      }).then(save, (error: unknown) => {
        if (job.signal.aborted || inlineJobs.current.get(cid) !== job) return;
        if (!transientMailReadError(error)) {
          save(null);
          return;
        }
        const attempts = (inlineRetries.current.get(cid)?.attempts ?? 0) + 1;
        if (attempts > 3) {
          // Show the reader's unavailable placeholder until a new online
          // event or a fresh opening. Never retry indefinitely in place.
          inlineRetries.current.set(cid, { attempts });
          setInline(previous => ({ ...previous, [cid]: null }));
          return;
        }
        const timer = setTimeout(() => {
          inlineRetries.current.set(cid, { attempts });
          setRetryEpoch(value => value + 1);
        }, 1000 * 2 ** (attempts - 1));
        inlineRetries.current.set(cid, { attempts, timer });
      }).finally(() => {
        if (inlineJobs.current.get(cid) === job) inlineJobs.current.delete(cid);
      });
    }
  }, [account, thread, message.id, inlineDemand, mediaEnabled, retryEpoch]);

  const attachmentScope = JSON.stringify([scope, account, thread, message.id]);
  const [refreshedAttachments, setRefreshedAttachments] = useState<{
    key: string;
    attachments: MailAttachmentMeta[];
    previous: MailAttachmentMeta[] | undefined;
  } | null>(null);
  const projectedAttachments = loaded?.attachments ?? message.attachments;
  const activeAttachments =
    refreshedAttachments?.key === attachmentScope &&
    refreshedAttachments.previous === projectedAttachments
      ? refreshedAttachments.attachments
      : projectedAttachments;
  const fullOriginalIds = useMemo(() => new Set<string>(), [account, thread, message.id]);
  const loadManagedAttachment = async (
    id: string,
    signal: AbortSignal,
    maxBytes?: number,
    preview?: 'thumb',
    derivedOnly = false,
  ): Promise<Blob> => {
    const meta = activeAttachments?.find((item) => item.id === id);
    const metaGen = meta?.authGeneration;
    if (isDesktopRuntime() && meta?.assetRef && meta.sourceRevision && typeof metaGen === 'number' && metaGen > 0) {
      try {
        // Prefer thumb cache when requested, falling back to original cache so original-fallback is never stored twice.
        const identity = {
          mailbox: account,
          assetId: meta.assetRef,
          sourceRevision: meta.sourceRevision,
          authGeneration: metaGen,
        };
        const thumbnail = preview === 'thumb'
          ? await desktopPlatform.readAttachmentCache({ ...identity, variant: 'thumb' })
          : null;
        const cached = thumbnail ?? (derivedOnly
          ? null
          : await desktopPlatform.readAttachmentCache({ ...identity, variant: 'original' }));
        signal.throwIfAborted();
        const cacheLimit = derivedOnly ? 512 * 1024 : maxBytes;
        if (cached && (cacheLimit === undefined || cached.byteLength <= cacheLimit)) {
          if (thumbnail) fullOriginalIds.delete(id);
          else fullOriginalIds.add(id);
          return new Blob([cached.buffer as ArrayBuffer], { type: thumbnail ? 'image/webp' : meta.contentType || 'application/octet-stream' });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        // Fall through to online fetch.
      }
    }
    const { blob, originalFallback } = await readMailAttachmentWithVariant(
      account,
      thread,
      message.id,
      id,
      signal,
      maxBytes,
      preview,
      derivedOnly,
    ).catch(async (reason: unknown) => {
      const error = reason as { status?: number; code?: string };
      if (
        error.status !== 404 ||
        !['provider_not_found', 'not_found', 'mail_not_found'].includes(error.code ?? '') ||
        signal.aborted ||
        getMemoryCacheScope() !== scope
      )
        throw reason;
      // A legacy Gmail retrieval ID can change. Refresh the exact message's
      // metadata, not a guessed filename match, before offering a new handle.
      try {
        const { message: detail } = await readMailMessage(account, thread, message.id, signal);
        signal.throwIfAborted();
        if (
          getMemoryCacheScope() !== scope ||
          detail.id !== message.id ||
          detail.attachments?.some((item) => item.id === id)
        )
          throw reason;
        setRefreshedAttachments({
          key: attachmentScope,
          attachments: detail.attachments ?? [],
          previous: projectedAttachments,
        });
        void appQueryClient.invalidateQueries({
          queryKey: queryKeys.mail.thread(account, thread),
          predicate: (query) => query.queryKey[5] === scope,
        });
      } catch {
        if (signal.aborted) signal.throwIfAborted();
        throw reason;
      }
      throw new Error('附件信息已刷新，请重新选择附件后下载。');
    });
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (preview !== 'thumb' || originalFallback) {
      fullOriginalIds.add(id);
    }
    if (isDesktopRuntime() && meta?.assetRef && meta.sourceRevision && typeof metaGen === 'number' && metaGen > 0) {
      const targetVariant = preview === 'thumb' && !originalFallback ? 'thumb' : 'original';
      void blob.arrayBuffer().then((buf) => {
        if (signal.aborted) return;
        return desktopPlatform.writeAttachmentCache({
          mailbox: account,
          assetId: meta.assetRef!,
          sourceRevision: meta.sourceRevision!,
          variant: targetVariant,
          partKind: 'att',
          messageId: message.id,
          authGeneration: metaGen,
          mimeType: targetVariant === 'thumb' ? 'image/webp' : meta.contentType || 'application/octet-stream',
          bytes: new Uint8Array(buf),
        });
      }).catch(() => {});
    }
    return blob;
  };

  const attachments = (
    <MailFiles
      readOnly
      automaticPreviews={mediaEnabled && (!message.bodyMissing || Boolean(loaded && !loaded.bodyMissing))}
      files={loaded?.files ?? message.files}
      providerAttachments={activeAttachments}
      exportFiles={exportContext && activeAttachments ? (request, signal) =>
        exportMailFiles(exportContext, scope, account, message.id, activeAttachments, request, signal) : undefined}
      loadAttachment={(id, signal, maxBytes) => loadManagedAttachment(id, signal, maxBytes)}
      loadThumbnail={(id, signal, maxBytes, derivedOnly) =>
        loadManagedAttachment(id, signal, maxBytes, 'thumb', derivedOnly)
      }
      isThumbnailCachedOriginal={(id) => fullOriginalIds.has(id)}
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
        resolvedInlineImages={inline}
        snippet={loaded?.snippet || message.body}
        truncated={loaded?.truncated ?? message.truncated}
        originalRead={originalRead}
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
