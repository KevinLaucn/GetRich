import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent,
} from 'react';
import { Button } from '@/components/ui/button';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import {
  mailImageUnavailable,
  isInlineMailImage,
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
type MountedReaderState = {
  source: MailReaderSource;
  content: HTMLElement;
  css: string;
  inline: InlineSlot[];
  originals: WeakMap<Text, string>;
};
const mountedReaderState = new WeakMap<ShadowRoot, MountedReaderState>();

interface ParsedMailTranslation {
  nodes: Array<{ id: string; text: string }> | null;
  segments: string[] | null;
  plainText: string;
}

const NON_TRANSLATABLE_SELECTOR =
  '[hidden], [aria-hidden="true"], svg, noscript, template, style, script';

function isSignatureDelimiter(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '--' || trimmed === '——';
}

function parseMailTranslation(raw?: string | null): ParsedMailTranslation | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { v?: unknown; s?: unknown; nodes?: unknown };
      if (parsed && parsed.v === 2 && Array.isArray(parsed.nodes)) {
        const nodes = parsed.nodes.filter(
          (item): item is { id: string; text: string } =>
            Boolean(
              item &&
              typeof item === 'object' &&
              'id' in item &&
              'text' in item &&
              typeof item.id === 'string' &&
              typeof item.text === 'string',
            ),
        );
        if (nodes.length === parsed.nodes.length) {
          return { nodes, segments: null, plainText: nodes.map((n) => n.text).join('\n') };
        }
        return null;
      }
      if (parsed && parsed.v === 1 && Array.isArray(parsed.s)) {
        const segments = parsed.s.map((item) => (typeof item === 'string' ? item : String(item ?? '')));
        return { nodes: null, segments, plainText: segments.join('\n') };
      }
    } catch {
      // Fallback to plain text if payload is not structured JSON.
    }
  }
  return { nodes: null, segments: null, plainText: raw };
}

function collectBodyTextNodes(shadow: ShadowRoot, originals: WeakMap<Text, string>): Text[] {
  const nodes: Text[] = [];
  for (const child of Array.from(shadow.childNodes)) {
    if (child instanceof HTMLStyleElement) continue;
    const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent || parent.closest(NON_TRANSLATABLE_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let current = walker.nextNode();
    while (current) {
      if (current instanceof Text) {
        const original = originals.get(current) ?? current.nodeValue ?? '';
        if (original.trim().length > 0 && !isSignatureDelimiter(original)) nodes.push(current);
      }
      current = walker.nextNode();
    }
  }
  return nodes;
}

function applyTranslationToShadow(shadow: ShadowRoot | null | undefined, translatedText?: string | null): void {
  if (!shadow) return;
  const state = mountedReaderState.get(shadow);
  if (!state) return;
  const nodes = collectBodyTextNodes(shadow, state.originals);
  const parsed = parseMailTranslation(translatedText);
  if (!parsed) {
    for (const node of nodes) {
      const original = state.originals.get(node);
      if (original !== undefined && node.nodeValue !== original) {
        node.nodeValue = original;
      }
    }
    return;
  }

  for (const node of nodes) {
    if (!state.originals.has(node)) {
      state.originals.set(node, node.nodeValue ?? '');
    }
  }

  if (parsed.nodes) {
    if (
      parsed.nodes.length !== nodes.length ||
      parsed.nodes.some((entry, idx) => entry.id !== `n${idx}` || !entry.text.trim())
    ) {
      // Strict validation failed: preserve original text instead of partial/misaligned translation.
      for (const node of nodes) {
        const original = state.originals.get(node);
        if (original !== undefined && node.nodeValue !== original) {
          node.nodeValue = original;
        }
      }
      return;
    }
    nodes.forEach((node, index) => {
      const original = state.originals.get(node) ?? node.nodeValue ?? '';
      const leading = original.match(/^\s*/)?.[0] ?? '';
      const trailing = original.match(/\s*$/)?.[0] ?? '';
      node.nodeValue = `${leading}${parsed.nodes![index].text}${trailing}`;
    });
    return;
  }

  const replacements = parsed.segments ?? parsed.plainText.split(/\n+/).filter((line) => line.trim().length > 0);
  if (!replacements.length) return;

  nodes.forEach((node, index) => {
    const original = state.originals.get(node) ?? node.nodeValue ?? '';
    const leading = original.match(/^\s*/)?.[0] ?? '';
    const trailing = original.match(/\s*$/)?.[0] ?? '';
    if (parsed.segments && index < replacements.length) {
      node.nodeValue = `${leading}${replacements[index]}${trailing}`;
    } else if (!parsed.segments && index === 0) {
      node.nodeValue = `${leading}${parsed.plainText}${trailing}`;
    } else if (!parsed.segments) {
      node.nodeValue = '';
    }
  });
}
const inlineValueOf = new WeakMap<Element, string | null>();
const failedMediaFallbacks = new WeakMap<Element, Element>();

function observeImage(img: HTMLImageElement, source: Element): void {
  const addPreviewAffordance = () => {
    // Only bytes already decoded by the mail reader. Preserve real links,
    // and don't convert remote requests or blocked placeholders into previews.
    if (!isInlineMailImage(img.getAttribute('src') ?? '') || img.closest('a[href]')) return;
    img.dataset.mailInlineZoom = '';
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', img.alt ? `查看原图：${img.alt}` : '查看原图');
  };
  if (!(img.complete && img.naturalWidth > 0)) img.dataset.mailImageLoading = '';
  else queueMicrotask(addPreviewAffordance);
  img.addEventListener('load', () => {
    if (!img.isConnected) return;
    if (source instanceof HTMLImageElement && !source.hasAttribute('data-mail-image-reserved')) {
      rememberDecodedMailImage(source, img);
    }
    delete img.dataset.mailImageLoading;
    addPreviewAffordance();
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

let sharedLayoutSheet: CSSStyleSheet | null = null;
function getLayoutStyleSheet(): CSSStyleSheet | null {
  if (typeof CSSStyleSheet === 'undefined') return null;
  if (!sharedLayoutSheet) {
    sharedLayoutSheet = new CSSStyleSheet();
    sharedLayoutSheet.replaceSync(readerStyles);
  }
  return sharedLayoutSheet;
}

function renderReader(element: HTMLDivElement, source: MailReaderSource, content: HTMLElement, css: string): void {
  const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
  const previous = mountedReaderState.get(shadow);
  if (previous?.content === content && previous.css === css) return;
  if (previous?.source === source && previous.css === css && patchMedia(shadow, previous.content, content)) {
    mountedReaderState.set(shadow, {
      source,
      content,
      css,
      inline: indexInlineSlots(shadow, content),
      originals: previous.originals,
    });
    return;
  }
  const rendered = document.importNode(content, true);
  const preparedImages = content.querySelectorAll('img');
  rendered.querySelectorAll('img').forEach((img, index) => observeImage(img, preparedImages[index]));
  const layoutSheet = getLayoutStyleSheet();
  if (layoutSheet && 'adoptedStyleSheets' in shadow) {
    const sheets: CSSStyleSheet[] = [layoutSheet];
    if (css) {
      const senderSheet = new CSSStyleSheet();
      senderSheet.replaceSync(css);
      sheets.push(senderSheet);
    }
    shadow.adoptedStyleSheets = sheets;
    shadow.replaceChildren(rendered);
  } else {
    const layout = document.createElement('style');
    layout.textContent = readerStyles;
    const senderFormatting = document.createElement('style');
    senderFormatting.textContent = css;
    shadow.replaceChildren(layout, senderFormatting, rendered);
  }
  mountedReaderState.set(shadow, {
    source,
    content,
    css,
    inline: indexInlineSlots(shadow, content),
    originals: new WeakMap<Text, string>(),
  });
}

export interface MailReaderDocumentProps {
  body?: string | null;
  snippet?: string | null;
  truncated?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  inlineImages?: Record<string, string | null | undefined>;
  /** Provider resolution is independent of an optimistic local display fallback. */
  resolvedInlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
  sent?: boolean;
  inlineIds?: readonly string[];
  mediaEnabled?: boolean;
  onInlineDemand?: (ids: readonly string[]) => void;
  translatedText?: string | null;
}

export function MailReaderDocument({
  body,
  snippet,
  truncated,
  remoteImages,
  inlineImages,
  resolvedInlineImages = inlineImages,
  blockTrackers = true,
  sent = false,
  inlineIds = emptyIds,
  mediaEnabled = true,
  onInlineDemand,
  translatedText,
}: MailReaderDocumentProps) {
  const [manualLoaded, setManualLoaded] = useState(false);
  const [historyOpened, setHistoryOpened] = useState(false);
  const [paintedSource, setPaintedSource] = useState<MailReaderSource | null>(null);
  const imageOrigin = useRef<HTMLImageElement | null>(null);
  const [preview, setPreview] = useState<{ src: string; name: string; source: MailReaderSource | null }>();
  const [previewOpen, setPreviewOpen] = useState(false);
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
  function openImage(event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) {
    if ('key' in event && (event.repeat || (event.key !== 'Enter' && event.key !== ' '))) return;
    const image = event.nativeEvent.composedPath()[0];
    if (!(image instanceof HTMLImageElement) || !image.hasAttribute('data-mail-inline-zoom') ||
        image.closest('a[href]') || !image.complete || !image.naturalWidth) return;
    const src = image.getAttribute('src') ?? '';
    if (!isInlineMailImage(src)) return;
    event.preventDefault();
    event.stopPropagation();
    imageOrigin.current = image;
    setPreview({ src, name: image.alt || '邮件内嵌图片', source });
    setPreviewOpen(true);
  }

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
      resolvedInlineImages,
    ) : emptyIds;
    onInlineDemand(ids);
  }, [history, inlineIds, resolvedInlineImages, mediaEnabled, mediaReady, onInlineDemand, visible]);

  const hasLayout = Boolean(visible?.content.childElementCount || visible?.css);
  const bodyHost = useRef<HTMLDivElement | null>(null);
  const historyHost = useRef<HTMLDivElement | null>(null);
  const mountBody = useCallback((element: HTMLDivElement | null) => {
    bodyHost.current = element;
    if (element && source && visible) {
      renderReader(element, source, visible.content, visible.css);
      applyTranslationToShadow(element.shadowRoot, translatedText);
    }
  }, [source, translatedText, visible]);
  const mountHistory = useCallback((element: HTMLDivElement | null) => {
    historyHost.current = element;
    if (element && source && history) renderReader(element, source, history.content, history.css);
  }, [source, history]);
  useLayoutEffect(() => {
    const data = mediaReady ? inlineImages : undefined;
    updateInlineReader(bodyHost.current, data);
    updateInlineReader(historyHost.current, data);
  }, [history, inlineImages, mediaReady, visible]);
  useLayoutEffect(() => {
    applyTranslationToShadow(bodyHost.current?.shadowRoot, translatedText);
  }, [translatedText, visible]);
  const parsedPlainTranslation = useMemo(() => parseMailTranslation(translatedText), [translatedText]);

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
        <div className="mx-provider-message" ref={mountBody} onClick={openImage} onKeyDown={openImage} />
      ) : (
        <p className="mx-message-text mx-provider-message" data-plain>
          {parsedPlainTranslation?.plainText || visible?.content.textContent || snippet || (!visible && '此邮件的正文格式无法显示。')}
        </p>
      )}
      {source?.hasHistory && (
        <MailQuote onOpenChange={setHistoryOpened}>
          {history ? <div className="mx-provider-message" ref={mountHistory} onClick={openImage} onKeyDown={openImage} /> : <span />}
        </MailQuote>
      )}
      {truncated && <p role="note">正文过长，此处仅显示前半部分。</p>}
      {preview && preview.source === source && mediaEnabled && (
        <ImageLightbox
          src={preview.src}
          name={preview.name}
          originRef={imageOrigin}
          open={previewOpen}
          onOpenChange={setPreviewOpen}
        />
      )}
    </>
  );
}
