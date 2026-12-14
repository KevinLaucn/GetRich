import { safeMailStyle } from './safe-mail-style.js';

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
const mailLayoutTags = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION', 'HR', 'H4', 'H5', 'H6']);
const trackerUrlPattern =
  /(?:\/mail-open\/[A-Za-z0-9_-]{43}\.png(?:[?#]|$)|list-manage\.com\/track\/open|sendgrid\.net\/wf\/open|trk\.klaviyo\.com|track\.hubspot\.com|sidekickopen\d*\.com|mandrillapp\.com\/track\/open|email\.mg\.[^/]+\/o\/|postmarkapp\.com\/.*open|google-analytics\.com\/collect|doubleclick\.net|\/(?:track\/open|open\.(?:gif|png)|pixel\.(?:gif|png)|spacer\.gif|beacon\/))/i;

function tinyDimension(value) {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(trimmed);
  return match ? Number(match[1]) <= 1 : false;
}

export function isEmailTrackerImage(element) {
  const src = (element.getAttribute('src') || '').trim();
  if (/^cid:|^data:image\//i.test(src)) return false;
  if (trackerUrlPattern.test(src)) return true;
  const style = element.getAttribute('style') || '';
  if (/(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\b)/i.test(style)) {
    return true;
  }
  const attrW = element.getAttribute('width');
  const attrH = element.getAttribute('height');
  if (tinyDimension(attrW) && tinyDimension(attrH)) return true;
  const styleW = style.match(/(?:^|;)\s*(?:max-)?width\s*:\s*([^;!]+)/i)?.[1];
  const styleH = style.match(/(?:^|;)\s*(?:max-)?height\s*:\s*([^;!]+)/i)?.[1];
  return tinyDimension(styleW) && tinyDimension(styleH);
}

export function safeRichLink(value) {
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function cleanRichHtml(html, {
  imageSource, keepChecklist = false, keepMailLayout = false, blockTrackers = true, decorateMailElement,
} = {}) {
  // Parse into an inert fragment; only pass freshly created, allowed elements
  // and validated links to Lexical. Pasted markup cannot load external assets.
  const template = document.createElement('template');
  template.innerHTML = html;
  const clean = document.implementation.createHTMLDocument('');
  const preserveAlignment = !!decorateMailElement;
  let omittedImage = false;
  let blockedTrackers = 0;
  function append(parent, source) {
    if (source.nodeType === Node.TEXT_NODE) {
      parent.append(clean.createTextNode(source.textContent));
      return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE || skipTags.has(source.tagName)) return;
    if (source.tagName === 'IMG') {
      // Do not count our own sent copy as a recipient open. Also suppress
      // tracking pixels (1x1, hidden CSS, or known ESP tracking endpoints).
      if (keepMailLayout) {
        const rawSrc = source.getAttribute('src') || '';
        if (/\/mail-open\/[A-Za-z0-9_-]{43}\.png(?:[?#]|$)/.test(rawSrc)) return;
        if (blockTrackers && isEmailTrackerImage(source)) {
          blockedTrackers += 1;
          return;
        }
      }
      const src = imageSource?.(source.getAttribute('src') || '');
      if (src) {
        const image = clean.createElement('img');
        image.setAttribute('alt', keepMailLayout ? (source.getAttribute('alt') ?? '').slice(0, 300) : '内嵌图片');
        if (decorateMailElement) decorateMailElement(source, image, src);
        else image.setAttribute('src', src);
        if (keepMailLayout) safeMailStyle(source, image, { preserveAlignment });
        parent.append(image);
      } else omittedImage = true;
      return;
    }
    const link = source.tagName === 'A' ? safeRichLink(source.getAttribute('href') || '') : null;
    const tag = source.tagName === 'A' && !link ? 'SPAN'
      : keepMailLayout && source.tagName === 'CENTER' && !preserveAlignment ? 'DIV' : source.tagName;
    const element = richTags.has(tag) || (keepMailLayout && (mailLayoutTags.has(tag) || (preserveAlignment && tag === 'CENTER')))
      ? clean.createElement(tag) : parent;
    if (element !== parent) parent.append(element);
    if (keepMailLayout && element !== parent) {
      if (source.tagName === 'CENTER' && !preserveAlignment) element.style.textAlign = 'center';
      safeMailStyle(source, element, { preserveAlignment });
      decorateMailElement?.(source, element);
    }
    if (link) element.setAttribute('href', link);
    if (keepMailLayout && ['TD', 'TH'].includes(tag)) {
      for (const attribute of ['colspan', 'rowspan']) {
        const span = source.getAttribute(attribute);
        if (/^[1-9]\d?$/.test(span ?? '')) element.setAttribute(attribute, span);
      }
    }
    if (keepMailLayout && tag === 'HR') return;
    if (keepMailLayout) {
      source.childNodes.forEach((child) => append(element, child));
      return;
    }
    if (keepChecklist && tag === 'LI' && source.getAttribute('role') === 'checkbox') {
      element.style.listStyleType = 'none';
      element.append(source.getAttribute('aria-checked') === 'true' ? '☑ ' : '☐ ');
    }
    let target = element;
    const style = source.getAttribute('style') || '';
    const readStyle = (name) =>
      style
        .match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;!]+)`, 'i'))?.[1]
        .trim()
        .toLowerCase() || '';
    const weight = readStyle('font-weight');
    const decoration = readStyle('text-decoration-line') || readStyle('text-decoration');
    for (const [enabled, name] of [
      [weight === 'bold' || Number(weight) >= 600, 'strong'],
      [readStyle('font-style') === 'italic', 'em'],
      [decoration.includes('underline'), 'u'],
    ]) {
      if (!enabled) continue;
      const wrapper = clean.createElement(name);
      target.append(wrapper);
      target = wrapper;
    }
    source.childNodes.forEach((child) => append(target, child));
  }
  template.content.childNodes.forEach((child) => append(clean.body, child));
  return { clean, omittedImage, blockedTrackers, source: template.content };
}
