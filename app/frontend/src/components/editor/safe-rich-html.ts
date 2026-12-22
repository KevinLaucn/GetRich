export type RichHtmlImageSource = (src: string, source: Element) => string | null | undefined;

export interface RichHtmlLayout {
  allowedTags: ReadonlySet<string>;
  skipImage: (source: Element) => boolean;
  unavailableImage?: (source: Element) => HTMLElement | null;
  decorateImage: (source: Element, image: HTMLImageElement, src: string) => void;
  mapTag: (tagName: string) => string;
  decorateElement: (source: Element, element: HTMLElement) => void;
}

export interface CleanRichHtmlOptions {
  imageSource?: RichHtmlImageSource;
  keepChecklist?: boolean;
  layout?: RichHtmlLayout;
  fullDocument?: boolean;
}

export interface CleanRichHtmlResult {
  clean: Document;
  omittedImage: boolean;
  source: DocumentFragment;
  sourceDocument?: Document;
}

const richTags = new Set([
  'A',
  'B',
  'BLOCKQUOTE',
  'BR',
  'CODE',
  'DEL',
  'DIV',
  'EM',
  'H1',
  'H2',
  'H3',
  'I',
  'LI',
  'MARK',
  'OL',
  'P',
  'PRE',
  'S',
  'SPAN',
  'STRIKE',
  'STRONG',
  'U',
  'UL',
]);
const skipTags = new Set(['HEAD', 'IFRAME', 'NOSCRIPT', 'OBJECT', 'SCRIPT', 'STYLE', 'SVG', 'TEMPLATE', 'TITLE']);

export function safeRichLink(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const MAX_RICH_HTML_BYTES = 1_500_000;
const MAX_RICH_DOM_NODES = 12_000;
const MAX_RICH_DOM_DEPTH = 48;
const MAX_RICH_TABLE_CELLS = 4_000;

export function cleanRichHtml(
  html: string,
  { imageSource, keepChecklist = false, layout, fullDocument = false }: CleanRichHtmlOptions = {},
): CleanRichHtmlResult {
  let truncatedByBudget = false;
  if (html.length > MAX_RICH_HTML_BYTES) {
    html = html.slice(0, MAX_RICH_HTML_BYTES);
    truncatedByBudget = true;
  }
  // Parse into an inert fragment or inert HTMLDocument; only pass freshly created,
  // allowed elements and validated links downstream. Never load external assets.
  const clean = document.implementation.createHTMLDocument('');
  let sourceFragment: DocumentFragment;
  let sourceDocument: Document | undefined;
  if (fullDocument && typeof DOMParser !== 'undefined') {
    sourceDocument = new DOMParser().parseFromString(html, 'text/html');
    sourceFragment = document.createDocumentFragment();
    if (sourceDocument.body) {
      layout?.decorateElement(sourceDocument.body, clean.body);
    }
  } else {
    const template = document.createElement('template');
    template.innerHTML = html;
    sourceFragment = template.content;
  }
  let omittedImage = false;
  let visitedNodes = 0;
  let tableCells = 0;
  function append(parent: ParentNode, source: Node, depth: number) {
    if (visitedNodes >= MAX_RICH_DOM_NODES) {
      truncatedByBudget = true;
      return;
    }
    if (depth > MAX_RICH_DOM_DEPTH) {
      truncatedByBudget = true;
      return;
    }
    visitedNodes += 1;
    if (source.nodeType === Node.TEXT_NODE) {
      parent.append(clean.createTextNode(source.textContent ?? ''));
      return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return;
    const sourceEl = source as Element;
    if (skipTags.has(sourceEl.tagName)) return;
    if (sourceEl.tagName === 'TD' || sourceEl.tagName === 'TH') {
      tableCells += 1;
      if (tableCells > MAX_RICH_TABLE_CELLS) {
        truncatedByBudget = true;
        return;
      }
    }
    if (sourceEl.tagName === 'IMG') {
      if (layout?.skipImage(sourceEl)) return;
      const src = imageSource?.(sourceEl.getAttribute('src') || '', sourceEl);
      if (src) {
        const image = clean.createElement('img');
        if (layout) layout.decorateImage(sourceEl, image, src);
        else {
          image.setAttribute('alt', '内嵌图片');
          image.setAttribute('src', src);
        }
        parent.append(image);
      } else {
        omittedImage = true;
        const replacement = layout?.unavailableImage?.(sourceEl);
        if (replacement) parent.append(replacement);
      }
      return;
    }
    const link = sourceEl.tagName === 'A' ? safeRichLink(sourceEl.getAttribute('href') || '') : null;
    const tag =
      sourceEl.tagName === 'A' && !link
        ? 'SPAN'
        : (layout?.mapTag(sourceEl.tagName) ?? sourceEl.tagName);
    const element =
      richTags.has(tag) || layout?.allowedTags.has(tag) ? clean.createElement(tag) : parent;
    if (element !== parent && element instanceof HTMLElement) {
      parent.append(element);
      layout?.decorateElement(sourceEl, element);
    }
    if (link && element instanceof HTMLElement) element.setAttribute('href', link);
    if (layout) {
      if (tag !== 'HR') sourceEl.childNodes.forEach((child) => append(element, child, depth + 1));
      return;
    }
    if (
      keepChecklist &&
      tag === 'LI' &&
      element instanceof HTMLElement &&
      sourceEl.getAttribute('role') === 'checkbox'
    ) {
      element.style.listStyleType = 'none';
      element.append(sourceEl.getAttribute('aria-checked') === 'true' ? '☑ ' : '☐ ');
    }
    let target: ParentNode = element;
    const style = sourceEl.getAttribute('style') || '';
    const readStyle = (name: string) =>
      style
        .match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;!]+)`, 'i'))?.[1]
        .trim()
        .toLowerCase() || '';
    const weight = readStyle('font-weight');
    const decoration = readStyle('text-decoration-line') || readStyle('text-decoration');
    const styleWrappers: Array<[boolean, 'strong' | 'em' | 'u']> = [
      [weight === 'bold' || Number(weight) >= 600, 'strong'],
      [readStyle('font-style') === 'italic', 'em'],
      [decoration.includes('underline'), 'u'],
    ];
    for (const [enabled, name] of styleWrappers) {
      if (!enabled) continue;
      const wrapper = clean.createElement(name);
      target.append(wrapper);
      target = wrapper;
    }
    sourceEl.childNodes.forEach((child) => append(target, child, depth + 1));
  }
  const rootChildren = sourceDocument?.body ? sourceDocument.body.childNodes : sourceFragment.childNodes;
  rootChildren.forEach((child) => append(clean.body, child, 0));
  if (truncatedByBudget) {
    const notice = clean.createElement('p');
    notice.textContent = '邮件正文过大，已按安全渲染预算截断后续内容。';
    clean.body.append(notice);
  }
  return { clean, omittedImage, source: sourceFragment, sourceDocument };
}
