import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  mailImageUnavailable,
  mailReaderPartInlineRefs,
  parseMailReaderSource,
  prepareMailReaderPart,
  prepareMailReaderInlineSlot,
  rememberDecodedMailImage,
  type MailReaderSource,
} from './mail-reader-document';
import type { MailReaderPreparationCache } from './mail-reader-preparation-cache';
import { MailQuote } from './MailMessageBody';
import { afterMailReaderPaint } from './mail-reader-paint';
import readerStyles from './mail-reader-document.css?raw';

export const MailReaderPreparationContext = createContext<MailReaderPreparationCache<MailReaderSource> | null>(null);

const emptyIds: readonly string[] = [];
const mediaSlotSelector = '[data-mail-media-key]';
type InlineSlot = { baseline: Element; live: Element; cid: string };
type MountedReaderState = { source: MailReaderSource; content: HTMLElement; css: string; inline: InlineSlot[] };
const mountedReaderState = new WeakMap<ShadowRoot, MountedReaderState>();
const inlineValueOf = new WeakMap<Element, string | null>();
const failedMediaFallbacks = new WeakMap<Element, Element>();

function observeImage(img: HTMLImageElement, source: Element): void {
  if (!(img.complete && img.naturalWidth > 0)) img.dataset.mailImageLoading = '';
  img.addEventListener('load', () => {
    if (!img.isConnected) return;
    if (source instanceof HTMLImageElement && !source.hasAttribute('data-mail-image-reserved')) {
      rememberDecodedMailImage(source, img);
    }
    delete img.dataset.mailImageLoading;
  }, { once: true });
  img.addEventListener('error', () => {
    if (!img.isConnected) return;
    delete img.dataset.mailImageLoading;
    img.dataset.mailImageFailed = '';
    const fallback = mailImageUnavailable(img);
    failedMediaFallbacks.set(img, fallback);
    img.after(fallback);
  }, { once: true });
}

function mediaSlots(container: ParentNode): Map<string, Element> {
  return new Map(Array.from(container.querySelectorAll(mediaSlotSelector), (slot) =>
    [slot.getAttribute('data-mail-media-key')!, slot] as const));
}

function patchMedia(shadow: ShadowRoot, previous: HTMLElement, next: HTMLElement): boolean {
  const old = mediaSlots(previous);
  const live = mediaSlots(shadow);
  const fresh = mediaSlots(next);
  if (old.size !== fresh.size || live.size !== fresh.size ||
      [...fresh.keys()].some((key) => !old.has(key) || !live.has(key))) return false;
  for (const [key, prepared] of fresh) {
    if (old.get(key)!.isEqualNode(prepared)) continue;
    const current = live.get(key)!;
    failedMediaFallbacks.get(current)?.remove();
    const replacement = document.importNode(prepared, true);
    if (replacement instanceof HTMLImageElement) observeImage(replacement, prepared);
    current.replaceWith(replacement);
  }
  return true;
}

function indexInlineSlots(shadow: ShadowRoot, content: HTMLElement): InlineSlot[] {
  const baseline = mediaSlots(content);
  return Array.from(shadow.querySelectorAll('[data-mail-inline-ref]')).flatMap((live) => {
    const key = live.getAttribute('data-mail-media-key');
    const cid = live.getAttribute('data-mail-inline-ref');
    const slot = key ? baseline.get(key) : undefined;
    return slot && cid ? [{ baseline: slot, live, cid }] : [];
  });
}

function updateInlineReader(element: HTMLDivElement | null, data?: Record<string, string | null | undefined>) {
  const shadow = element?.shadowRoot;
  const state = shadow && mountedReaderState.get(shadow);
  if (!state) return;
  for (const slot of state.inline) {
    const value = data && Object.hasOwn(data, slot.cid) ? data[slot.cid] : undefined;
    if (inlineValueOf.get(slot.live) === value) continue;
    const prepared = prepareMailReaderInlineSlot(state.source, slot.baseline, value);
    const replacement = document.importNode(prepared, true);
    if (replacement instanceof HTMLImageElement) observeImage(replacement, prepared);
    failedMediaFallbacks.get(slot.live)?.remove();
    slot.live.replaceWith(replacement);
    slot.live = replacement;
    if (value !== undefined) inlineValueOf.set(replacement, value);
  }
}

function renderReader(element: HTMLDivElement, source: MailReaderSource, content: HTMLElement, css: string): void {
  const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
  const previous = mountedReaderState.get(shadow);
  if (previous?.content === content && previous.css === css) return;
  if (previous?.source === source && previous.css === css && patchMedia(shadow, previous.content, content)) {
    mountedReaderState.set(shadow, { source, content, css, inline: indexInlineSlots(shadow, content) });
    return;
  }
  const layout = document.createElement('style');
  layout.textContent = readerStyles;
  const senderFormatting = document.createElement('style');
  senderFormatting.textContent = css;
  const rendered = document.importNode(content, true);
  const preparedImages = content.querySelectorAll('img');
  rendered.querySelectorAll('img').forEach((img, index) => observeImage(img, preparedImages[index]));
  shadow.replaceChildren(layout, senderFormatting, rendered);
  mountedReaderState.set(shadow, { source, content, css, inline: indexInlineSlots(shadow, content) });
}

export interface MailReaderDocumentProps {
  body?: string | null;
  snippet?: string | null;
  truncated?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  inlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
  sent?: boolean;
  inlineIds?: readonly string[];
  mediaEnabled?: boolean;
  onInlineDemand?: (ids: readonly string[]) => void;
}

export function MailReaderDocument({
  body,
  snippet,
  truncated,
  remoteImages,
  inlineImages,
  blockTrackers = true,
  sent = false,
  inlineIds = emptyIds,
  mediaEnabled = true,
  onInlineDemand,
}: MailReaderDocumentProps) {
  const [manualLoaded, setManualLoaded] = useState(false);
  const [historyOpened, setHistoryOpened] = useState(false);
  const [paintedSource, setPaintedSource] = useState<MailReaderSource | null>(null);
  const mode =
    remoteImages === 'manual' || remoteImages === 'always' || remoteImages === 'never'
      ? remoteImages
      : remoteImages === true
        ? 'always'
        : 'manual';
  const allowRemote = mode === 'always' || (mode === 'manual' && (sent || manualLoaded));
  const allowHistoryRemote = mode === 'always' || (mode === 'manual' && manualLoaded);
  const cache = useContext(MailReaderPreparationContext);
  const source = useMemo(() => {
    try {
      const options = { blockTrackers: sent || blockTrackers };
      const parse = () => parseMailReaderSource(body, options);
      return cache && body ? cache.read(body, String(options.blockTrackers), parse) : parse();
    } catch {
      return null;
    }
  }, [body, blockTrackers, sent, cache]);

  useEffect(() => {
    if (!mediaEnabled || !source || paintedSource === source) return;
    return afterMailReaderPaint(() => setPaintedSource(source));
  }, [mediaEnabled, paintedSource, source]);
  const mediaReady = mediaEnabled && source !== null && paintedSource === source;
  const visible = useMemo(() => {
    if (!source) return null;
    try {
      return prepareMailReaderPart(source, 'visible', {
        remoteImages: mediaReady && allowRemote,
        allowInlineData: mediaReady,
        pendingInlineIds: inlineIds,
      });
    } catch {
      return null;
    }
  }, [source, mediaReady, allowRemote, inlineIds]);
  const history = useMemo(() => {
    if (!source?.hasHistory || !historyOpened) return null;
    try {
      return prepareMailReaderPart(source, 'history', {
        remoteImages: mediaReady && allowHistoryRemote,
        allowInlineData: mediaReady,
        pendingInlineIds: inlineIds,
      });
    } catch {
      return null;
    }
  }, [source, historyOpened, mediaReady, allowHistoryRemote, inlineIds]);

  useEffect(() => {
    if (!onInlineDemand) return;
    const ids = mediaReady && mediaEnabled ? mailReaderPartInlineRefs(
      [...(visible?.inlineIds ?? emptyIds), ...(history?.inlineIds ?? emptyIds)],
      inlineIds,
    ) : emptyIds;
    onInlineDemand(ids);
  }, [history, inlineIds, mediaEnabled, mediaReady, onInlineDemand, visible]);

  const hasLayout = Boolean(visible?.content.childElementCount || visible?.css);
  const bodyHost = useRef<HTMLDivElement | null>(null);
  const historyHost = useRef<HTMLDivElement | null>(null);
  const mountBody = useCallback((element: HTMLDivElement | null) => {
    bodyHost.current = element;
    if (element && source && visible) renderReader(element, source, visible.content, visible.css);
  }, [source, visible]);
  const mountHistory = useCallback((element: HTMLDivElement | null) => {
    historyHost.current = element;
    if (element && source && history) renderReader(element, source, history.content, history.css);
  }, [source, history]);
  useLayoutEffect(() => {
    const data = mediaReady ? inlineImages : undefined;
    updateInlineReader(bodyHost.current, data);
    updateInlineReader(historyHost.current, data);
  }, [history, inlineImages, mediaReady, visible]);

  return (
    <>
      {mode === 'manual' && !sent && !allowRemote && (visible?.withheldExternalImages || history?.withheldExternalImages) && (
        <div className="mb-4 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>已阻止加载外链图片</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-auto cursor-pointer p-0 text-xs font-medium text-foreground no-underline hover:bg-transparent hover:text-foreground/80 hover:no-underline"
            onClick={() => setManualLoaded(true)}
          >
            显示图片
          </Button>
        </div>
      )}
      {hasLayout ? (
        <div className="mx-provider-message" ref={mountBody} />
      ) : (
        <p className="mx-message-text mx-provider-message" data-plain>
          {visible?.content.textContent || snippet || (!visible && '此邮件的正文格式无法显示。')}
        </p>
      )}
      {source?.hasHistory && (
        <MailQuote onOpenChange={setHistoryOpened}>
          {history ? <div className="mx-provider-message" ref={mountHistory} /> : <span />}
        </MailQuote>
      )}
      {truncated && <p role="note">正文过长，此处仅显示前半部分。</p>}
    </>
  );
}
