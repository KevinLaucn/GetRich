import {
  isSkippedRichHtmlElement,
  MAX_RICH_DOM_DEPTH,
  MAX_RICH_DOM_NODES,
  parseRichHtmlSource,
  type RichHtmlSource,
} from '@/components/editor/safe-rich-html';
import { cleanMailHtml, mailImageBlocked } from './clean-mail-html';
import {
  boundedMailImageDimension,
  inlineMailImageDimensions,
  mailImageLayoutDimensions,
  type MailImageDimensions,
} from '@/lib/mail-image-dimensions';

// Reading and composing intentionally use different policies. CSS rules are
// parsed while detached, then only formatting declarations reach the shadow.
const formatting =
  /^(?:color|opacity|background(?:-color|-image|-position|-size|-repeat)?|display|visibility|direction|float|clear|white-space|word-break|overflow-wrap|word-wrap|overflow(?:-[xy])?|text-overflow|vertical-align|line-height|letter-spacing|word-spacing|box-sizing|width|min-width|max-width|height|min-height|max-height|inline-size|min-inline-size|max-inline-size|block-size|aspect-ratio|object-fit|flex(?:-(?:direction|wrap|grow|shrink|basis))?|justify-content|align-(?:items|self|content)|(?:row-|column-)?gap|grid-template-columns|grid-gap|table-layout|border-collapse|border-spacing|empty-cells|caption-side|(?:margin|padding)(?:-(?:top|bottom|left|right|inline|block|inline-start|inline-end|block-start|block-end))?|border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?|border-(?:(?:top|bottom)-(?:left|right)-)?radius|box-shadow|font(?:-(?:family|weight|size|style|variant|stretch|feature-settings))?|text-(?:align|decoration(?:-line|-color|-style)?|indent|transform)|list-style(?:-(?:position|type))?|mso-hide)$/;
const valueFunctions = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'calc',
  'clamp',
  'min',
  'max',
  'linear-gradient',
  'radial-gradient',
  'repeating-linear-gradient',
  'fit-content',
]);
const safeColorAttr = /^(?:#[a-f\d]{3,8}|[a-z]{3,24}|rgba?\([\d\s,.%]+\)|hsla?\([\d\s,.%]+\))$/i;
const safeLegacySize = /^\d{1,4}(?:\.\d{1,2})?(?:px|%)?$/i;
const fontLegacySizeMap: Record<string, string> = {
  '1': '10px',
  '2': '13px',
  '3': '16px',
  '4': '18px',
  '5': '24px',
  '6': '32px',
  '7': '48px',
};
const inlineImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i;
export function isInlineMailImage(src: string): boolean {
  return src.length <= 2_800_000 && inlineImage.test(src);
}

export function mailImageUnavailable(image: Element, layout = image): HTMLSpanElement {
  const placeholder = image.ownerDocument.createElement('span');
  if (layout.hasAttribute('data-mail-image-reserved')) {
    for (const attr of ['style', 'class', 'dir']) {
      const value = layout.getAttribute(attr);
      if (value !== null) placeholder.setAttribute(attr, value);
    }
    placeholder.setAttribute('data-mail-image-reserved', '');
    if (placeholder.style.display === 'inline') placeholder.style.display = 'inline-block';
  }
  placeholder.setAttribute('data-mail-image-unavailable', '');
  const label = image.getAttribute('alt')?.trim().slice(0, 100);
  placeholder.textContent = label ? `图片加载失败（${label}）` : '图片加载失败';
  return placeholder;
}

const cssBudget = 96_000;
const maxRules = 900;

function cssValue(value: string): boolean {
  // No escapes, resource functions, CSS variables or sender-defined state that
  // could resolve in the host or indirectly cause an extra network request.
  return (
    !/[\\@{};<>]/.test(value) &&
    !/\burl\s*\(/i.test(value) &&
    !/\bexpression\s*\(/i.test(value) &&
    [...value.matchAll(/([\w-]+)\s*\(/g)].every((match) =>
      valueFunctions.has(match[1].toLowerCase()),
    ) &&
    !/\(\s*['"]/.test(value)
  );
}

function copyFormatting(from: CSSStyleDeclaration, to: CSSStyleDeclaration): void {
  for (const property of from) {
    const value = from.getPropertyValue(property);
    if (formatting.test(property) && cssValue(value) && property !== 'mso-hide') {
      to.setProperty(property, value, from.getPropertyPriority(property));
    }
  }
}

let inlineStyleParser: CSSStyleDeclaration | undefined;

/** Parsed sender attributes are inert data. The production CSP prevents the
 * DOMParser document's own element.style from reflecting those attributes. */
function parseInlineFormatting(raw: string): CSSStyleDeclaration {
  inlineStyleParser ??= document.createElement('span').style;
  // Never mount this parser element or copy its cssText to the reader.
  inlineStyleParser.cssText = raw;
  return inlineStyleParser;
}

function normalizeEmailSelector(selector: string): string {
  // Map `html` root selectors onto `body` inside the Shadow DOM document root.
  return selector.replace(/(^|[\s,>+~])html(?=[\s.:#[{,>+~]|$)/gi, '$1body');
}

function safeRules(source: string): string {
  const sheet = new CSSStyleSheet();
  // Constructed stylesheets ignore @import and are never adopted raw.
  sheet.replaceSync(source);
  let budget = maxRules;
  const rules = (list: CSSRuleList, depth: number): string => {
    if (depth > 4) return '';
    let css = '';
    for (const rule of list) {
      if (budget-- <= 0) break;
      if (rule instanceof CSSStyleRule) {
        const rawSelector = rule.selectorText;
        // Limit selectors to ordinary HTML selector syntax plus common pseudo
        // states. In particular, never select the host, parts or slotted nodes.
        if (rawSelector.length > 512 || /[\\&{}<]|:host|::|:has\s*\(/i.test(rawSelector)) continue;
        const selector = normalizeEmailSelector(rawSelector);
        const style = document.createElement('span').style;
        copyFormatting(rule.style, style);
        if (style.length) css += selector + '{' + style.cssText + '}\n';
      } else if (
        rule instanceof CSSMediaRule &&
        /^[\w\s():.,\-/]+$/.test(rule.conditionText)
      ) {
        const children = rules(rule.cssRules, depth + 1);
        if (children) css += '@media ' + rule.conditionText + '{' + children + '}\n';
      }
    }
    return css;
  };
  return rules(sheet.cssRules, 0);
}

export function inlineKey(src: string): string {
  try {
    return decodeURIComponent(src.slice(4).trim()).replace(/^<|>$/g, '');
  } catch {
    return '';
  }
}

export function mailReaderInlineRefs(html: string, ids: readonly string[], includeHistory: boolean): string[] {
  if (!html || !ids.length) return [];
  const source = parseMailReaderSource(html);
  const visible = prepareMailReaderPart(source, 'visible')?.inlineIds ?? [];
  const history = includeHistory ? prepareMailReaderPart(source, 'history')?.inlineIds ?? [] : [];
  return mailReaderPartInlineRefs([...visible, ...history], ids);
}

export type MailImageSourceKind = 'cid' | 'external' | 'data';

export interface MailImageSourceMeta {
  kind: MailImageSourceKind;
  host?: string;
  cid?: string;
}

export function isMailImageSourceEnabled(): boolean {
  try {
    const flag = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MAIL_IMAGE_SOURCE;
    return flag !== 'false';
  } catch {
    return true;
  }
}

export function resolveMailImageSourceMeta(rawSrc: string): MailImageSourceMeta | null {
  const src = rawSrc.trim();
  if (!src) return null;
  if (/^cid:/i.test(src)) {
    const cid = inlineKey(src);
    return { kind: 'cid', ...(cid ? { cid } : {}) };
  }
  if (isInlineMailImage(src)) {
    return { kind: 'data' };
  }
  const safeUrl = safeExternalImage(src);
  if (safeUrl) {
    try {
      const host = new URL(safeUrl).hostname.toLowerCase();
      return { kind: 'external', ...(host ? { host } : {}) };
    } catch {
      return { kind: 'external' };
    }
  }
  return null;
}

export function getMailReaderImageSource(
  source: MailReaderSource | null | undefined,
  mediaKeyValue: string | null | undefined,
): MailImageSourceMeta | null {
  if (!source || !mediaKeyValue) return null;
  return readerSources.get(source)?.mediaSources.get(mediaKeyValue) ?? null;
}

export function mailReaderPartInlineRefs(
  refs: readonly string[],
  availableIds: readonly string[],
  resolvedImages?: Record<string, string | null | undefined>,
): string[] {
  if (!refs.length || !availableIds.length) return [];
  const available = new Set(availableIds);
  const pending = refs.filter(
    (id) => available.has(id) && (!resolvedImages || !Object.hasOwn(resolvedImages, id)),
  );
  return [...new Set(pending)].slice(0, 40);
}

function safeExternalImage(src: string): string | null {
  try {
    const normalized = src.trim().startsWith('//') ? `https:${src.trim()}` : src;
    const url = new URL(normalized);
    // Some older templates still use HTTP for public image sources. Upgrade
    // the default endpoint only; never request the original URL or fall back.
    if (/^http:\/\//i.test(normalized) && url.protocol === 'http:' && !url.port) {
      url.protocol = 'https:';
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (url.port && url.port !== '443') ||
      !host.includes('.') ||
      host === window.location.hostname ||
      /^[\d.]+$/.test(host) ||
      /\.(localhost|local|internal|test|invalid|example|lan|home|onion|arpa)$/.test(host)
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function applyLegacyHtmlAttributes(source: Element, target: HTMLElement): void {
  const setIfEmpty = (prop: string, val: string) => {
    if (!target.style.getPropertyValue(prop)) target.style.setProperty(prop, val);
  };

  const bgcolor = source.getAttribute('bgcolor')?.trim();
  if (bgcolor && safeColorAttr.test(bgcolor)) setIfEmpty('background-color', bgcolor);

  const textColor = source.getAttribute('text')?.trim();
  if (target.tagName === 'BODY' && textColor && safeColorAttr.test(textColor)) {
    setIfEmpty('color', textColor);
  }

  const valign = source.getAttribute('valign')?.trim().toLowerCase();
  if (valign && /^(?:top|middle|bottom|baseline)$/.test(valign)) {
    setIfEmpty('vertical-align', valign);
  }

  const align = source.getAttribute('align')?.trim().toLowerCase();
  const parentAlign = source.parentElement?.getAttribute('align')?.trim().toLowerCase();
  const inCenterParent =
    source.parentElement?.tagName === 'CENTER' || parentAlign === 'center';
  if (target.tagName === 'TABLE' && (align === 'center' || inCenterParent)) {
    setIfEmpty('margin-inline', 'auto');
  } else if (align && /^(?:left|center|right|justify)$/.test(align)) {
    setIfEmpty('text-align', align);
  }

  for (const dim of ['width', 'height'] as const) {
    const raw = source.getAttribute(dim)?.trim();
    if (raw && safeLegacySize.test(raw)) {
      setIfEmpty(dim, /^\d+(?:\.\d+)?$/.test(raw) ? `${raw}px` : raw);
    }
  }

  if (target.tagName === 'FONT') {
    const color = source.getAttribute('color')?.trim();
    if (color && safeColorAttr.test(color)) setIfEmpty('color', color);
    const face = source.getAttribute('face')?.trim();
    if (face && /^[\w\s,"'-]{1,120}$/i.test(face)) setIfEmpty('font-family', face);
    const size = source.getAttribute('size')?.trim();
    if (size && Object.hasOwn(fontLegacySizeMap, size)) setIfEmpty('font-size', fontLegacySizeMap[size]);
  }

  if ((target.tagName === 'TD' || target.tagName === 'TH') && source.hasAttribute('nowrap')) {
    setIfEmpty('white-space', 'nowrap');
  }

  if (target.tagName === 'CENTER') {
    setIfEmpty('text-align', 'center');
  }
}

function decorate(source: Element, target: HTMLElement, imageUrl?: string): void {
  for (const name of ['class', 'id']) {
    const value = source.getAttribute(name);
    if (value && value.length <= 1_024) target.setAttribute(name, value);
  }
  const dir = source.getAttribute('dir');
  if (dir && /^(?:ltr|rtl|auto)$/i.test(dir)) target.setAttribute('dir', dir);
  const align = source.getAttribute('align')?.trim().toLowerCase();
  if (align && /^(?:left|center|right|justify|middle|top|bottom|baseline)$/.test(align)) {
    target.setAttribute('align', align);
  }
  const raw = source.getAttribute('style');
  const formatting = raw ? parseInlineFormatting(raw) : undefined;
  if (formatting) copyFormatting(formatting, target.style);
  if (
    source.hasAttribute('hidden') ||
    formatting?.display === 'none' ||
    (raw && /(?:^|;)\s*mso-hide\s*:\s*all\s*(?:!important\s*)?(?:;|$)/i.test(raw))
  ) {
    target.hidden = true;
  }
  applyLegacyHtmlAttributes(source, target);

  if (target.tagName === 'TABLE') {
    for (const name of ['cellpadding', 'cellspacing', 'border']) {
      const value = source.getAttribute(name);
      if (value && /^\d{1,3}$/.test(value)) target.setAttribute(name, value);
    }
  }
  if (target.tagName === 'COL' || target.tagName === 'COLGROUP') {
    const span = source.getAttribute('span');
    if (span && /^[1-9]\d?$/.test(span)) target.setAttribute('span', span);
  }
  if (target instanceof HTMLAnchorElement) {
    target.target = '_blank';
    target.rel = 'noopener noreferrer';
  }
  if (imageUrl && target instanceof HTMLImageElement) {
    reserveImageLayout(source, target, imageUrl);
    target.loading = 'lazy';
    target.decoding = 'async';
    target.referrerPolicy = 'no-referrer';
    target.src = imageUrl;
  }
}

function reserveImageLayout(
  source: Element,
  target: HTMLElement,
  imageUrl?: string,
  cachedSize?: MailImageDimensions,
): boolean {
  const { style } = target;
  const cssWidth = style.width;
  const cssHeight = style.height;
  const cssPixels = boundedMailImageDimension(cssWidth);
  const width = boundedMailImageDimension(source.getAttribute('width')) ?? cssPixels;
  const height = boundedMailImageDimension(source.getAttribute('height')) ?? boundedMailImageDimension(cssHeight);
  const intrinsic = cachedSize ?? ((width === undefined || height === undefined) && imageUrl
    ? inlineMailImageDimensions(imageUrl) : undefined);
  const size = mailImageLayoutDimensions(width, height, intrinsic);
  if (!size) return false;
  if (target instanceof HTMLImageElement) {
    target.width = size.width;
    target.height = size.height;
  } else if (style.display === 'inline') {
    // Inline replaced elements accept dimensions; a text span needs a box.
    style.display = 'inline-block';
  }
  const relativeWidth = /^\d{1,3}(?:\.\d+)?%$/.test(cssWidth) && parseFloat(cssWidth) <= 100;
  const cssLayout = cssPixels ? mailImageLayoutDimensions(cssPixels, undefined, size) : undefined;
  style.width = relativeWidth ? cssWidth : `${cssLayout?.width ?? size.width}px`;
  style.height = 'auto';
  style.aspectRatio = `${size.width} / ${size.height}`;
  target.setAttribute('data-mail-image-reserved', '');
  return true;
}

// By this point the browser has already loaded the image under its current
// privacy policy. Update only the cached detached tree for a future mount.
export function rememberDecodedMailImage(
  prepared: HTMLImageElement,
  rendered: HTMLImageElement,
): void {
  if (prepared.hasAttribute('data-mail-image-reserved')) return;
  const { naturalWidth, naturalHeight } = rendered;
  if (naturalWidth && naturalHeight) {
    reserveImageLayout(prepared, prepared, undefined, { width: naturalWidth, height: naturalHeight });
  }
}

function reservedPlaceholder(source: Element): HTMLSpanElement | null {
  const box = source.ownerDocument.createElement('span');
  decorate(source, box);
  if (!reserveImageLayout(source, box)) return null;
  box.setAttribute('aria-hidden', 'true');
  return box;
}

type QuoteKind = 'block' | 'tail';

// Only recognize provider reply/forward scaffolding, never an ordinary editorial blockquote.
function historyQuoteKind(element: Element): QuoteKind | null {
  if (element.tagName !== 'BLOCKQUOTE' && element.tagName !== 'DIV') return null;
  if (
    element.matches(
      'blockquote[type="cite"], blockquote.gmail_quote, div.moz-forward-container, div.AppleOriginalContents, div#mail-editor-reference-message-container',
    ) ||
    (element.matches('div.gmail_quote, div.gmail_quote_container') &&
      element.querySelector('blockquote, .gmail_attr'))
  ) {
    return 'block';
  }
  if (element.matches('div#divRplyFwdMsg, div.OutlookMessageHeader, div#appendonsend, div.moz-cite-prefix')) {
    return 'tail';
  }
  if (element.tagName === 'DIV') {
    const text = (element.textContent ?? '').trim();
    const lines = text.split(/\r?\n/).slice(0, 6).map((l) => l.trim());
    const firstLine = lines[0] ?? '';
    const hasForwardHeaderFields = lines.some((l) => /^(?:From|发件人|Subject|主题|Date|日期)\s*[:：]/i.test(l));
    if (
      hasForwardHeaderFields &&
      /^(?:-{5,}\s*Forwarded message\s*-{5,}|-{5,}\s*原始邮件\s*-{5,}|Begin forwarded message:)$/i.test(
        firstLine,
      )
    ) {
      return 'tail';
    }
  }
  return null;
}

function meaningfulMailLeaf(node: Node, blockTrackers: boolean): boolean {
  if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent?.trim());
  if (!(node instanceof Element) || node.tagName !== 'IMG' || mailImageBlocked(node, blockTrackers)) return false;
  const src = (node.getAttribute('src') ?? '').trim();
  return /^cid:/i.test(src) || isInlineMailImage(src) || Boolean(safeExternalImage(src));
}

// Inspect raw, detached structure only: never copy/format quoted content here.
// Return true from the visitor to stop, or false to skip the node's descendants.
function scanMailSource(
  roots: Iterable<Node>,
  visit: (node: Node, depth: number) => boolean | undefined,
): void {
  let remaining = MAX_RICH_DOM_NODES;
  function scan(nodes: Iterable<Node>, depth: number): boolean {
    if (depth > MAX_RICH_DOM_DEPTH) return false;
    for (const node of nodes) {
      if (remaining-- <= 0) return true;
      const next = visit(node, depth);
      if (next === true) return true;
      if (
        next !== false && node instanceof Element &&
        !isSkippedRichHtmlElement(node) && node.tagName !== 'HR' && node.tagName !== 'IMG' &&
        scan(node.childNodes, depth + 1)
      ) return true;
    }
    return false;
  }
  scan(roots, 0);
}

const plainUrlPattern = /(https?:\/\/[^\s<>"')]+|mailto:[^\s<>"')]+)/gi;

function wrapPlainTextBody(body: HTMLElement): void {
  const raw = body.textContent ?? '';
  if (!raw.trim()) return;
  const container = body.ownerDocument.createElement('div');
  container.setAttribute('data-mail-plain', '');
  for (const [lineIndex, line] of raw.split('\n').entries()) {
    if (lineIndex) container.append(body.ownerDocument.createTextNode('\n'));
    let lastIndex = 0;
    for (const match of line.matchAll(plainUrlPattern)) {
      const idx = match.index ?? 0;
      if (idx > lastIndex) {
        container.append(body.ownerDocument.createTextNode(line.slice(lastIndex, idx)));
      }
      const href = match[0];
      try {
        const parsed = new URL(href);
        if (['https:', 'http:', 'mailto:'].includes(parsed.protocol)) {
          const anchor = body.ownerDocument.createElement('a');
          anchor.href = parsed.href;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          anchor.textContent = href;
          container.append(anchor);
        } else {
          container.append(body.ownerDocument.createTextNode(href));
        }
      } catch {
        container.append(body.ownerDocument.createTextNode(href));
      }
      lastIndex = idx + href.length;
    }
    if (lastIndex < line.length) {
      container.append(body.ownerDocument.createTextNode(line.slice(lastIndex)));
    }
  }
  body.replaceChildren(container);
}

export interface PrepareMailReaderPartOptions {
  allowInlineData?: boolean;
  remoteImages?: boolean;
  inlineImages?: Record<string, string | null | undefined>;
  pendingInlineIds?: readonly string[];
}

export interface PrepareMailReaderOptions extends PrepareMailReaderPartOptions {
  remoteHistoryImages?: boolean;
  blockTrackers?: boolean;
  collectInlineIds?: boolean;
}

export interface PreparedMailReaderPart {
  content: HTMLElement;
  css: string;
  withheldExternalImages: boolean;
  inlineIds: string[];
}

export interface PreparedMailReaderDocument {
  content: HTMLElement;
  history: HTMLElement | null;
  css: string;
  withheldExternalImages: boolean;
  visibleInlineIds: string[];
  historyInlineIds: string[];
}

export interface MailReaderSource {
  readonly hasHistory: boolean;
}

type ReaderPart = 'visible' | 'history';

interface ReaderSourceState {
  raw: RichHtmlSource;
  historyRoots: Set<Node>;
  visibleStyles: Element[];
  blockTrackers: boolean;
  css: Partial<Record<ReaderPart, string>>;
  mediaKeys: WeakMap<Element, string>;
  mediaSources: Map<string, MailImageSourceMeta>;
  inlineSources: Map<string, Element>;
  mediaSequence: number;
}

// The raw DOM is inert and private. Only freshly sanitized document parts leave this module.
const readerSources = new WeakMap<MailReaderSource, ReaderSourceState>();

export function parseMailReaderSource(
  body?: string | null,
  { blockTrackers = true }: { blockTrackers?: boolean } = {},
): MailReaderSource {
  const raw = parseRichHtmlSource(body ?? '', true);
  const root = raw.document?.body ?? raw.fragment;
  const historyRoots = new Set<Node>();
  const visibleStyles = new Set<Element>(raw.document?.head?.querySelectorAll('style') ?? []);
  let visibleMeaningful = false;
  scanMailSource(root.childNodes, (node, depth) => {
    if (historyRoots.has(node)) return false;
    if (node instanceof Element) {
      const kind = historyQuoteKind(node);
      if (kind === 'block') {
        historyRoots.add(node);
        return false;
      }
      if (kind === 'tail' && depth === 0 && node.nextSibling) {
        for (let sibling: Node | null = node; sibling; sibling = sibling.nextSibling) historyRoots.add(sibling);
        return true;
      }
      if (node.tagName === 'STYLE') visibleStyles.add(node);
    }
    if (!visibleMeaningful && meaningfulMailLeaf(node, blockTrackers)) visibleMeaningful = true;
    return undefined;
  });
  let historyMeaningful = false;
  if (visibleMeaningful && historyRoots.size) {
    scanMailSource(historyRoots, (node) => {
      if (meaningfulMailLeaf(node, blockTrackers)) {
        historyMeaningful = true;
        return true;
      }
      return undefined;
    });
  }
  const hasHistory = visibleMeaningful && historyMeaningful;
  if (!hasHistory && historyRoots.size) {
    // Provider markup can wrap the entire body. Do not hide the only content.
    scanMailSource(root.childNodes, (node) => {
      if (node instanceof Element && node.tagName === 'STYLE') visibleStyles.add(node);
      return undefined;
    });
    historyRoots.clear();
  }
  const source = Object.freeze({ hasHistory });
  readerSources.set(source, {
    raw, historyRoots, visibleStyles: [...visibleStyles], blockTrackers, css: {}, mediaKeys: new WeakMap(),
    mediaSources: new Map(),
    inlineSources: new Map(),
    mediaSequence: 0,
  });
  return source;
}

function partStyles(source: ReaderSourceState, part: ReaderPart): string {
  const cached = source.css[part];
  if (cached !== undefined) return cached;
  let authoredCss = '';
  const collect = (element: Element) => {
    if (authoredCss.length >= cssBudget) return;
    authoredCss += (element.textContent ?? '').slice(0, cssBudget - authoredCss.length) + '\n';
  };
  source.visibleStyles.forEach(collect);
  if (part === 'history' && authoredCss.length < cssBudget) {
    scanMailSource(source.historyRoots, (node) => {
      if (node instanceof Element && node.tagName === 'STYLE') collect(node);
      return authoredCss.length >= cssBudget || undefined;
    });
  }
  const css = safeRules(authoredCss);
  source.css[part] = css;
  return css;
}

function mediaKey(state: ReaderSourceState, source: Element, target: HTMLElement): void {
  let key = state.mediaKeys.get(source);
  if (!key) {
    key = String(++state.mediaSequence);
    state.mediaKeys.set(source, key);
  }
  target.setAttribute('data-mail-media-key', key);
  const original = (source.getAttribute('src') ?? '').trim();
  if (!state.mediaSources.has(key)) {
    const meta = resolveMailImageSourceMeta(original);
    if (meta) state.mediaSources.set(key, meta);
  }
  const cid = /^cid:/i.test(original) ? inlineKey(original) : '';
  if (cid) {
    state.inlineSources.set(key, source);
    target.setAttribute('data-mail-inline-ref', cid);
  }
}

/** Project one CID from the same inert source used by the sanitizer. */
export function prepareMailReaderInlineSlot(
  source: MailReaderSource,
  baseline: Element,
  value?: string | null,
): Element {
  const state = readerSources.get(source);
  const key = baseline.getAttribute('data-mail-media-key');
  const original = key && state?.inlineSources.get(key);
  if (!state || !original || value === undefined) return baseline;
  if (value === null || !isInlineMailImage(value)) {
    const fallback = mailImageUnavailable(original, baseline);
    mediaKey(state, original, fallback);
    return fallback;
  }
  const image = baseline.ownerDocument.createElement('img');
  image.alt = (original.getAttribute('alt') ?? '').slice(0, 300);
  decorate(original, image, value);
  mediaKey(state, original, image);
  return image;
}

export function prepareMailReaderPart(
  source: MailReaderSource,
  part: ReaderPart,
  { allowInlineData = true, remoteImages = false, inlineImages, pendingInlineIds = [] }: PrepareMailReaderPartOptions = {},
): PreparedMailReaderPart | null {
  const state = readerSources.get(source);
  if (!state || (part === 'history' && !source.hasHistory)) return null;
  let withheldExternalImages = false;
  const inlineIds = new Set<string>();
  const pending = new Set(pendingInlineIds);
  const { clean } = cleanMailHtml(state.raw, {
    blockTrackers: state.blockTrackers,
    rootNodes: part === 'history' ? state.historyRoots : undefined,
    skipSourceNode: part === 'visible' && source.hasHistory ? (node) => state.historyRoots.has(node) : undefined,
    decorateMailElement: (original, target, imageUrl) => {
      decorate(original, target, imageUrl);
      if (imageUrl) mediaKey(state, original, target);
    },
    imageSource: (value) => {
      const src = value.trim();
      if (/^cid:/i.test(src)) {
        const key = inlineKey(src);
        if (key) inlineIds.add(key);
        const data = inlineImages && Object.hasOwn(inlineImages, key) ? inlineImages[key] : null;
        return typeof data === 'string' && isInlineMailImage(data) ? data : null;
      }
      if (isInlineMailImage(src)) return allowInlineData ? src : null;
      const url = safeExternalImage(src);
      if (url && !remoteImages) withheldExternalImages = true;
      return remoteImages ? url : null;
    },
    unavailableImage: (element) => {
      const src = (element.getAttribute('src') ?? '').trim();
      const isCid = /^cid:/i.test(src);
      const isEmbedded = !isCid && !allowInlineData && isInlineMailImage(src);
      if (!isCid && !isEmbedded && !safeExternalImage(src)) return null;
      const box = reservedPlaceholder(element);
      let slot: HTMLElement;
      if (isCid) {
        const key = inlineKey(src);
        if (pending.has(key) && !Object.hasOwn(inlineImages ?? {}, key)) {
          slot = box ?? element.ownerDocument.createElement('span');
          slot.setAttribute('data-mail-image-reserved', '');
          slot.setAttribute('aria-hidden', 'true');
        } else {
          slot = mailImageUnavailable(element, box ?? element);
        }
      } else {
        slot = box ?? element.ownerDocument.createElement('span');
        if (!box) slot.hidden = true;
      }
      mediaKey(state, element, slot);
      return slot;
    },
  });
  const css = partStyles(state, part);
  if (part === 'visible' && !clean.body.childElementCount && !css && clean.body.textContent?.trim()) {
    wrapPlainTextBody(clean.body);
  }
  return { content: clean.body, css, withheldExternalImages, inlineIds: [...inlineIds] };
}

export function prepareMailReaderDocument(
  body: string | null | undefined,
  { allowInlineData = true, remoteImages = false, remoteHistoryImages = false, inlineImages, blockTrackers = true, pendingInlineIds = [], collectInlineIds = false }: PrepareMailReaderOptions = {},
): PreparedMailReaderDocument {
  const source = parseMailReaderSource(body, { blockTrackers });
  const options = { allowInlineData, inlineImages, pendingInlineIds };
  const visible = prepareMailReaderPart(source, 'visible', { ...options, remoteImages })!;
  const history = prepareMailReaderPart(source, 'history', { ...options, remoteImages: remoteHistoryImages });
  return {
    content: visible.content,
    history: history?.content ?? null,
    css: collectInlineIds ? '' : visible.css,
    withheldExternalImages: visible.withheldExternalImages || Boolean(history?.withheldExternalImages),
    visibleInlineIds: collectInlineIds ? visible.inlineIds : [],
    historyInlineIds: collectInlineIds ? history?.inlineIds ?? [] : [],
  };
}
