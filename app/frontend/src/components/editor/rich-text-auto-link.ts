import { LinkifyIt } from 'linkify-it';
import { safeRichLink } from './safe-rich-html.ts';

export interface RichAutoLinkMatch {
  index: number;
  length: number;
  text: string;
  url: string;
}

// Explicit links may use any host. For protocol-less text, only recognize
// common suffixes so filenames and ordinary dotted text are less likely to link.
const linkifier = new LinkifyIt({ fuzzyLink: true }).tlds(
  [
    'app',
    'biz',
    'cn',
    'co',
    'com',
    'dev',
    'edu',
    'gov',
    'info',
    'io',
    'me',
    'net',
    'org',
    'shop',
    'site',
    'store',
    'tv',
    'uk',
    'us',
    'xyz',
  ],
  false,
);
const safeSchemas = new Set(['', '//', 'http:', 'https:', 'mailto:']);
const prosePunctuation = /[。，、！？；：）】》”’]/u;

export function findRichAutoLink(text: string): RichAutoLinkMatch | null {
  for (const match of linkifier.match(text) || []) {
    if (!safeSchemas.has(match.schema)) continue;
    // A Chinese sentence may have no space after its punctuation. Keep that
    // punctuation and the following prose outside a URL (encoded paths still work).
    const [label] = match.raw.split(prosePunctuation, 1);
    const href = !match.schema
      ? `https://${label}`
      : match.schema === '//'
        ? `https:${label}`
        : match.schema === 'mailto:' && !/^mailto:/i.test(label)
          ? `mailto:${label}`
          : label;
    const url = safeRichLink(href);
    if (url) return { index: match.index, length: label.length, text: label, url };
  }
  return null;
}

export function wholeRichLink(value: string): string | null {
  const text = value.trim();
  const match = findRichAutoLink(text);
  return match?.index === 0 && match.length === text.length ? match.url : null;
}
