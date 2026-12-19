import { cleanMailHtml } from './clean-mail-html';
import {
  boundedMailImageDimension,
  inlineMailImageDimensions,
  mailImageLayoutDimensions,
  type MailImageDimensions,
} from './mail-image-dimensions';
import { safeMailStyle } from './safe-mail-style';

// Reading and composing intentionally use different policies. CSS rules are
// parsed while detached, then only formatting declarations reach the shadow.
const formatting =
  /^(?:color|opacity|background-color|display|visibility|direction|float|clear|white-space|word-break|overflow-wrap|vertical-align|line-height|letter-spacing|word-spacing|box-sizing|width|min-width|max-width|height|min-height|max-height|table-layout|border-collapse|border-spacing|(?:margin|padding)(?:-(?:top|bottom|left|right|inline|block))?|border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?|border-radius|font(?:-(?:family|weight|size|style|variant))?|text-(?:align|decoration(?:-line|-color|-style)?|indent|transform)|list-style-(?:position|type)|mso-hide)$/;
const valueFunctions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'calc', 'clamp', 'min', 'max']);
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
        const selector = rule.selectorText;
        // Limit selectors to ordinary HTML selector syntax plus common pseudo
        // states. In particular, never select the host, parts or slotted nodes.
        if (selector.length > 512 || /[\\&{}<]|:host|::|:has\s*\(/i.test(selector)) continue;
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

function inlineKey(src: string): string {
  return src.slice(4).trim().replace(/^<|>$/g, '');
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

  if (target.tagName === 'TABLE') {
    for (const name of ['cellpadding', 'cellspacing', 'border']) {
      const value = source.getAttribute(name);
      if (value && /^\d{1,3}$/.test(value)) target.setAttribute(name, value);
    }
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
  safeMailStyle(source, box, { preserveAlignment: true });
  decorate(source, box);
  if (!reserveImageLayout(source, box)) return null;
  box.setAttribute('aria-hidden', 'true');
  return box;
}

const readerImage = 'img, [data-mail-image-reserved]';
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
  history.append(...roots);
  return history;
}

export interface PrepareMailReaderOptions {
  remoteImages?: boolean;
  inlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
  pendingInlineIds?: readonly string[];
}

export interface PreparedMailReaderDocument {
  content: HTMLElement;
  history: HTMLElement | null;
  css: string;
  withheldExternalImages: boolean;
}

export function prepareMailReaderDocument(
  body: string | null | undefined,
  { remoteImages = false, inlineImages, blockTrackers = true, pendingInlineIds = [] }: PrepareMailReaderOptions = {},
): PreparedMailReaderDocument {
  const candidates: Array<[HTMLElement, QuoteKind]> = [];
  let withheldExternalImages = false;
  const { clean, source } = cleanMailHtml(body || '', {
    blockTrackers,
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
      const external = safeExternalImage(src);
      if (external && !remoteImages) withheldExternalImages = true;
      return remoteImages ? external : null;
    },
    unavailableImage: (element) => {
      const src = (element.getAttribute('src') ?? '').trim();
      if (/^cid:/i.test(src)) {
        const key = inlineKey(src);
        const box = reservedPlaceholder(element);
        if (pendingInlineIds.includes(key) && !Object.hasOwn(inlineImages ?? {}, key)) return box;
        return mailImageUnavailable(element, box ?? element);
      }
      // Privacy-blocked and invalid sources are not failed network requests.
      return !remoteImages && safeExternalImage(src) ? reservedPlaceholder(element) : null;
    },
  });
  let authoredCss = '';
  for (const element of source.querySelectorAll('style')) {
    authoredCss += (element.textContent ?? '').slice(0, cssBudget - authoredCss.length) + '\n';
    if (authoredCss.length >= cssBudget) break;
  }
  const history = extractHistoryQuotes(clean.body, candidates);
  return {
    content: clean.body,
    history,
    css: safeRules(authoredCss),
    withheldExternalImages,
  };
}
