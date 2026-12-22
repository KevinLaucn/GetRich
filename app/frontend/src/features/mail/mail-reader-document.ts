import { cleanMailHtml } from './clean-mail-html';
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
function isInlineMailImage(src: string): boolean {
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
  const { visibleInlineIds, historyInlineIds } = prepareMailReaderDocument(html, { collectInlineIds: true });
  const available = new Set(ids);
  const relevant = includeHistory ? [...visibleInlineIds, ...historyInlineIds] : visibleInlineIds;
  return [...new Set(relevant.filter((id) => available.has(id)))].slice(0, 40);
}

function safeExternalImage(src: string): string | null {
  try {
    const url = new URL(src);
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
  if (align) {
    if (target.tagName === 'TABLE' && align === 'center') {
      setIfEmpty('margin-inline', 'auto');
    } else if (/^(?:left|center|right|justify)$/.test(align)) {
      setIfEmpty('text-align', align);
    }
  }

  if (target.tagName !== 'IMG') {
    for (const dim of ['width', 'height'] as const) {
      const raw = source.getAttribute(dim)?.trim();
      if (raw && safeLegacySize.test(raw)) {
        setIfEmpty(dim, /^\d+(?:\.\d+)?$/.test(raw) ? `${raw}px` : raw);
      }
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
  if (source instanceof HTMLElement && source.style?.length) {
    copyFormatting(source.style, target.style);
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

const readerImage = 'img, [data-mail-image-reserved], [data-mail-image-unavailable]';
type QuoteKind = 'block' | 'tail';

// Only recognize provider reply scaffolding, never an ordinary editorial blockquote.
function historyQuoteKind(element: Element): QuoteKind | null {
  if (
    element.matches('blockquote[type="cite"], blockquote.gmail_quote') ||
    (element.matches('div.gmail_quote, div.gmail_quote_container') &&
      element.querySelector('blockquote, .gmail_attr'))
  ) {
    return 'block';
  }
  if (element.matches('div#divRplyFwdMsg')) return 'tail';
  return null;
}

function extractHistoryQuotes(
  content: HTMLElement,
  candidates: Array<[HTMLElement, QuoteKind]>,
): HTMLElement | null {
  const selected = new Set<Node>();
  for (const [node, kind] of candidates) {
    if (kind === 'tail') {
      if (node.parentNode !== content || !node.nextSibling) continue;
      for (let sibling: Node | null = node; sibling; sibling = sibling.nextSibling) {
        selected.add(sibling);
      }
    } else {
      selected.add(node);
    }
  }
  const roots = [...selected]
    .filter((node) => {
      for (let parent = node.parentNode; parent && parent !== content; parent = parent.parentNode) {
        if (selected.has(parent)) return false;
      }
      return true;
    })
    .sort((left, right) =>
      left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
  if (!roots.length) return null;
  const meaningful = (node: Node): boolean =>
    node.nodeType === Node.TEXT_NODE
      ? Boolean((node.textContent ?? '').trim())
      : node instanceof Element
        ? Boolean((node.textContent ?? '').trim() || node.matches(readerImage) || node.querySelector(readerImage))
        : false;
  if (!roots.some(meaningful)) return null;
  const remainder = content.ownerDocument.createTreeWalker(
    content,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node: Node) {
        if (selected.has(node)) return NodeFilter.FILTER_REJECT;
        return (node.nodeType === Node.TEXT_NODE && meaningful(node)) ||
          (node instanceof Element && node.matches(readerImage))
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    },
  );
  if (!remainder.nextNode()) return null;
  const history = content.ownerDocument.createElement('body');
  for (const attr of ['class', 'id', 'dir', 'style']) {
    const val = content.getAttribute(attr);
    if (val !== null) history.setAttribute(attr, val);
  }
  history.append(...roots);
  return history;
}

const plainUrlPattern = /(https?:\/\/[^\s<>"')]+|mailto:[^\s<>"')]+)/gi;

function wrapPlainTextBody(body: HTMLElement): void {
  const raw = body.textContent ?? '';
  if (!raw.trim()) return;
  const container = body.ownerDocument.createElement('div');
  container.setAttribute('data-mail-plain', '');
  let lastIndex = 0;
  for (const match of raw.matchAll(plainUrlPattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      container.append(body.ownerDocument.createTextNode(raw.slice(lastIndex, idx)));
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
  if (lastIndex < raw.length) {
    container.append(body.ownerDocument.createTextNode(raw.slice(lastIndex)));
  }
  body.replaceChildren(container);
}

export interface PrepareMailReaderOptions {
  remoteImages?: boolean;
  remoteHistoryImages?: boolean;
  inlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
  pendingInlineIds?: readonly string[];
  collectInlineIds?: boolean;
}

export interface PreparedMailReaderDocument {
  content: HTMLElement;
  history: HTMLElement | null;
  css: string;
  withheldExternalImages: boolean;
  visibleInlineIds: string[];
  historyInlineIds: string[];
}

export function prepareMailReaderDocument(
  body: string | null | undefined,
  { remoteImages = false, remoteHistoryImages = false, inlineImages, blockTrackers = true, pendingInlineIds = [], collectInlineIds = false }: PrepareMailReaderOptions = {},
): PreparedMailReaderDocument {
  const candidates: Array<[HTMLElement, QuoteKind]> = [];
  let withheldExternalImages = false;
  const inlineSlots = new Map<HTMLElement, string>();
  const externalSlots = new Map<HTMLElement, { source: Element; url: string; reserved: boolean }>();
  const { clean, source, sourceDocument } = cleanMailHtml(body || '', {
    blockTrackers,
    fullDocument: true,
    decorateMailElement: (sourceElement, target, imageUrl) => {
      decorate(sourceElement, target, imageUrl);
      const kind = historyQuoteKind(sourceElement);
      if (kind) candidates.push([target, kind]);
    },
    imageSource: (value) => {
      const src = value.trim();
      if (/^cid:/i.test(src)) {
        const key = inlineKey(src);
        const data = inlineImages && Object.hasOwn(inlineImages, key) ? inlineImages[key] : null;
        return typeof data === 'string' && isInlineMailImage(data) ? data : null;
      }
      if (isInlineMailImage(src)) return src;
      // External URLs wait until the sanitized quote partition is known.
      return null;
    },
    unavailableImage: (element) => {
      const src = (element.getAttribute('src') ?? '').trim();
      if (/^cid:/i.test(src)) {
        const key = inlineKey(src);
        const box = reservedPlaceholder(element);
        if (collectInlineIds || (pendingInlineIds.includes(key) && !Object.hasOwn(inlineImages ?? {}, key))) {
          const slot = box ?? element.ownerDocument.createElement('span');
          slot.setAttribute('data-mail-image-reserved', '');
          slot.setAttribute('aria-hidden', 'true');
          if (collectInlineIds) inlineSlots.set(slot, key);
          return slot;
        }
        return mailImageUnavailable(element, box ?? element);
      }
      const url = safeExternalImage(src);
      if (!url) return null;
      const box = reservedPlaceholder(element);
      const slot = box ?? element.ownerDocument.createElement('span');
      // A valid image is meaningful content even when its dimensions are unknown.
      slot.setAttribute('data-mail-image-reserved', '');
      externalSlots.set(slot, { source: element, url, reserved: Boolean(box) });
      return slot;
    },
  });
  const history = extractHistoryQuotes(clean.body, candidates);
  const visibleInlineIds: string[] = [];
  const historyInlineIds: string[] = [];
  for (const [slot, id] of inlineSlots) {
    (history?.contains(slot) ? historyInlineIds : visibleInlineIds).push(id);
  }
  for (const [slot, { source, url, reserved }] of externalSlots) {
    const allowed = history?.contains(slot) ? remoteHistoryImages : remoteImages;
    if (!allowed) {
      withheldExternalImages = true;
      if (!reserved) slot.remove();
      continue;
    }
    const image = clean.createElement('img');
    image.alt = (source.getAttribute('alt') ?? '').slice(0, 300);
    decorate(source, image, url);
    slot.replaceWith(image);
  }
  if (collectInlineIds) {
    return { content: clean.body, history, css: '', withheldExternalImages, visibleInlineIds, historyInlineIds };
  }
  let authoredCss = '';
  const styleNodes = sourceDocument
    ? sourceDocument.querySelectorAll('style')
    : source.querySelectorAll('style');
  for (const element of styleNodes) {
    authoredCss += (element.textContent ?? '').slice(0, cssBudget - authoredCss.length) + '\n';
    if (authoredCss.length >= cssBudget) break;
  }
  const safeCss = safeRules(authoredCss);
  if (!clean.body.childElementCount && !safeCss && (clean.body.textContent ?? '').trim()) {
    wrapPlainTextBody(clean.body);
  }
  return {
    content: clean.body,
    history,
    css: safeCss,
    withheldExternalImages,
    visibleInlineIds,
    historyInlineIds,
  };
}
