import { cleanRichHtml, type CleanRichHtmlResult } from '@/components/editor/safe-rich-html';
import { safeMailStyle } from './safe-mail-style.ts';

const mailLayoutTags = new Set<string>([
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'CAPTION',
  'HR',
  'H4',
  'H5',
  'H6',
]);
const trackerUrlPattern =
  /(?:\/mail-open\/[A-Za-z0-9_-]{43}\.png(?:[?#]|$)|list-manage\.com\/track\/open|sendgrid\.net\/wf\/open|trk\.klaviyo\.com|track\.hubspot\.com|sidekickopen\d*\.com|mandrillapp\.com\/track\/open|email\.mg\.[^/]+\/o\/|postmarkapp\.com\/.*open|google-analytics\.com\/collect|doubleclick\.net|\/(?:track\/open|open\.(?:gif|png)|pixel\.(?:gif|png)|spacer\.gif|beacon\/))/i;

function tinyDimension(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(trimmed);
  return match ? Number(match[1]) <= 1 : false;
}

function isEmailTrackerImage(element: Element): boolean {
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

const alignedLayoutTags = new Set<string>([...mailLayoutTags, 'CENTER']);
const ownOpenPixel = /\/mail-open\/[A-Za-z0-9_-]{43}\.png(?:[?#]|$)/;

export interface CleanMailHtmlOptions {
  imageSource?: (src: string) => string | null | undefined;
  blockTrackers?: boolean;
  unavailableImage?: (source: Element) => HTMLElement | null;
  decorateMailElement?: (source: Element, target: HTMLElement, src?: string) => void;
}

export interface CleanMailHtmlResult extends CleanRichHtmlResult {
  blockedTrackers: number;
}

export function cleanMailHtml(
  html: string,
  { imageSource, blockTrackers = true, decorateMailElement, unavailableImage }: CleanMailHtmlOptions = {},
): CleanMailHtmlResult {
  const preserveAlignment = Boolean(decorateMailElement);
  let blockedTrackers = 0;
  const result = cleanRichHtml(html, {
    imageSource,
    layout: {
      allowedTags: preserveAlignment ? alignedLayoutTags : mailLayoutTags,
      mapTag: (tag: string) => (tag === 'CENTER' && !preserveAlignment ? 'DIV' : tag),
      skipImage(source: Element) {
        // Rendering a sent copy must never register as a recipient open.
        if (ownOpenPixel.test(source.getAttribute('src') || '')) return true;
        if (!blockTrackers || !isEmailTrackerImage(source)) return false;
        blockedTrackers += 1;
        return true;
      },
      unavailableImage,
      decorateImage(source: Element, image: HTMLImageElement, src: string) {
        image.setAttribute('alt', (source.getAttribute('alt') ?? '').slice(0, 300));
        if (decorateMailElement) decorateMailElement(source, image, src);
        else image.setAttribute('src', src);
        safeMailStyle(source, image, { preserveAlignment });
      },
      decorateElement(source: Element, element: HTMLElement) {
        if (source.tagName === 'CENTER' && !preserveAlignment) element.style.textAlign = 'center';
        safeMailStyle(source, element, { preserveAlignment });
        decorateMailElement?.(source, element);
        if (!['TD', 'TH'].includes(element.tagName)) return;
        for (const attribute of ['colspan', 'rowspan']) {
          const span = source.getAttribute(attribute);
          if (span && /^[1-9]\d?$/.test(span)) element.setAttribute(attribute, span);
        }
      },
    },
  });
  return { ...result, blockedTrackers };
}
