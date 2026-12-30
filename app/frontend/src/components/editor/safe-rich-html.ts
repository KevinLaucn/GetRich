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
  forExport?: boolean;
  imageSource?: RichHtmlImageSource;
  keepChecklist?: boolean;
  layout?: RichHtmlLayout;
  fullDocument?: boolean;
  rootNodes?: Iterable<Node>;
  skipSourceNode?: (source: Node) => boolean;
}

export interface CleanRichHtmlResult {
  clean: Document;
  truncated: boolean;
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
export const MAX_RICH_DOM_NODES = 12_000;
export const MAX_RICH_DOM_DEPTH = 48;
// An inert export can preserve deeper mail history (two wrappers per reply).
// Keep the same size, node and table limits; never export a display notice.
const MAX_EXPORT_DOM_DEPTH = 128;
const MAX_RICH_TABLE_CELLS = 4_000;

export function isSkippedRichHtmlElement(element: Element): boolean {
  return skipTags.has(element.tagName);
}

export interface RichHtmlSource {
  readonly fragment: DocumentFragment;
  readonly document?: Document;
  readonly truncated: boolean;
}

export function parseRichHtmlSource(html: string, fullDocument = false): RichHtmlSource {
  const truncated = html.length > MAX_RICH_HTML_BYTES;
  if (truncated) html = html.slice(0, MAX_RICH_HTML_BYTES);
  // Parse into an inert fragment or inert HTMLDocument; only pass freshly created,
  // allowed elements and validated links downstream. Never load external assets.
  if (fullDocument && typeof DOMParser !== 'undefined') {
    return {
      document: new DOMParser().parseFromString(html, 'text/html'),
      fragment: document.createDocumentFragment(),
      truncated,
    };
  }
  const template = document.createElement('template');
  template.innerHTML = html;
  return { fragment: template.content, truncated };
}

export function cleanRichHtml(
  html: string | RichHtmlSource,
  { imageSource, keepChecklist = false, layout, fullDocument = false, rootNodes, skipSourceNode, forExport = false }: CleanRichHtmlOptions = {},
): CleanRichHtmlResult {
  const { fragment: sourceFragment, document: sourceDocument, truncated } =
    typeof html === 'string' ? parseRichHtmlSource(html, fullDocument) : html;
  let truncatedByBudget = truncated && rootNodes === undefined;
  const depthLimit = forExport ? MAX_EXPORT_DOM_DEPTH : MAX_RICH_DOM_DEPTH;
  const clean = document.implementation.createHTMLDocument('');
  if (sourceDocument?.body) {
    layout?.decorateElement(sourceDocument.body, clean.body);
  }
  let omittedImage = false;
  let visitedNodes = 0;
  let tableCells = 0;
  function append(parent: ParentNode, source: Node, depth: number) {
    if (skipSourceNode?.(source)) return;
    if (visitedNodes >= MAX_RICH_DOM_NODES) {
      truncatedByBudget = true;
      return;
    }
    if (depth > depthLimit) {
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
    if (isSkippedRichHtmlElement(sourceEl)) return;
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
  const rootChildren = rootNodes ?? sourceDocument?.body?.childNodes ?? sourceFragment.childNodes;
  for (const child of rootChildren) append(clean.body, child, 0);
  if (truncatedByBudget && !forExport) {
    const notice = clean.createElement('p');
    notice.textContent = '邮件正文过大，已按安全渲染预算截断后续内容。';
    clean.body.append(notice);
  }
  return { clean, truncated: truncatedByBudget, omittedImage, source: sourceFragment, sourceDocument };
}
