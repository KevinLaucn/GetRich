import { decodeEditorHtml } from '@/components/editor/rich-text-content';
import { isImageData } from '@/components/editor/RichTextPaste';
import { inlineMailImageDimensions, type MailImageDimensions } from '@/lib/mail-image-dimensions';
import { cleanMailSignature } from './mail-signature';
export { localRichBody } from '@/components/editor/rich-text-content';

export interface MailInlineCidPart {
  cid: string;
  data: string;
  contentType: string;
  filename: string;
}

export interface MailCidMessageInput {
  editorState?: string | null;
  body?: string | null;
  signature?: string | null;
  quotedText?: string | null;
  cleanQuotedHtml?: HTMLElement | null;
}

// Serialized into the outgoing HTML for Gmail and other recipients. This
// is a display bound, never an instruction to resample the attached bytes.
const outgoingInlineDisplayWidth = 600;

export function buildCidContent(
  { editorState, body, signature, quotedText, cleanQuotedHtml }: MailCidMessageInput,
  namespace: string,
): { html: string; text: string; inline: MailInlineCidPart[] } {
  const reservedQuotedCids = new Set<string>();
  if (cleanQuotedHtml) {
    for (const image of cleanQuotedHtml.querySelectorAll<HTMLImageElement>('img[src]')) {
      const rawSrc = image.getAttribute('src')?.trim() ?? '';
      if (/^cid:/i.test(rawSrc)) {
        const quotedCid = rawSrc.slice(4).trim().replace(/^<|>$/g, '').toLowerCase();
        if (quotedCid) reservedQuotedCids.add(quotedCid);
      }
    }
  }
  const inline = new Map<string, MailInlineCidPart>();
  const dimensions = new Map<string, MailImageDimensions | undefined>();
  let sequence = 0;
  const root = editorState
    ? decodeEditorHtml(editorState, (src: string) => {
        if (!isImageData(src)) return null;
        let part = inline.get(src);
        if (!part) {
          const [descriptor, data] = src.split(',', 2);
          const contentType = descriptor.slice(5, descriptor.indexOf(';')).toLowerCase();
          let cid = '';
          do {
            sequence += 1;
            cid = `${namespace}.${sequence}@facai.invalid`;
          } while (reservedQuotedCids.has(cid.toLowerCase()));
          const extension = contentType.split('/')[1];
          part = { cid, data, contentType, filename: `inline-${sequence}.${extension}` };
          inline.set(src, part);
          dimensions.set(cid, inlineMailImageDimensions(src));
        }
        return `cid:${part.cid}`;
      })
    : document.implementation.createHTMLDocument('').body;
  for (const image of root.querySelectorAll<HTMLImageElement>('img[src^="cid:"]')) {
    const cid = image.getAttribute('src')!.slice(4);
    if (!dimensions.has(cid)) continue;
    const size = dimensions.get(cid);
    if (size) {
      const width = Math.min(size.width, outgoingInlineDisplayWidth);
      image.setAttribute('width', String(width));
      image.setAttribute('height', String(Math.max(1, Math.round(size.height * width / size.width))));
    }
    image.setAttribute('style', size
      ? 'max-width:100%;height:auto;'
      : `max-width:${outgoingInlineDisplayWidth}px;max-width:min(100%,${outgoingInlineDisplayWidth}px);height:auto;`);
  }
  if (!editorState) {
    const paragraph = root.ownerDocument.createElement('p');
    String(body || '')
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (index) paragraph.append(root.ownerDocument.createElement('br'));
        paragraph.append(line);
      });
    root.append(paragraph);
  }
  const sig = signature ? cleanMailSignature(signature) : null;
  if (sig?.textContent?.trim()) {
    const footer = root.ownerDocument.createElement('div');
    footer.append(
      ...Array.from(sig.childNodes, (node) => root.ownerDocument.importNode(node, true)),
    );
    root.append(footer);
  }
  function wrapGmailQuote(nodes: Node[]) {
    const container = root.ownerDocument.createElement('div');
    container.className = 'gmail_quote gmail_quote_container';
    const quote = root.ownerDocument.createElement('blockquote');
    quote.className = 'gmail_quote';
    quote.setAttribute('style', 'margin:0px 0px 0px 0.8ex;border-left:1px solid;padding-left:1ex');
    quote.append(...nodes);
    container.append(quote);
    return container;
  }
  if (quotedText) {
    const nodes: Node[] = [];
    quotedText.split(/\r?\n/).forEach((line, index) => {
      if (index) nodes.push(root.ownerDocument.createElement('br'));
      nodes.push(root.ownerDocument.createTextNode(line));
    });
    root.append(wrapGmailQuote(nodes));
  }
  if (cleanQuotedHtml) {
    const isContainer = cleanQuotedHtml.matches('div.gmail_quote, div.gmail_quote_container');
    const source = isContainer ? [cleanQuotedHtml] : Array.from(cleanQuotedHtml.childNodes);
    const imported = source.map((node) =>
      root.ownerDocument.importNode(node, true),
    );
    const container = isContainer ? cleanQuotedHtml : cleanQuotedHtml.firstElementChild;
    const hasGmailQuoteContainer = container?.matches('div.gmail_quote, div.gmail_quote_container');
    if (hasGmailQuoteContainer && container?.querySelector(':scope > .gmail_attr + blockquote.gmail_quote')) {
      // Keep this reply and its signature together. All earlier messages belong
      // to the single trailing quote, including their own nested history.
      const current = root.ownerDocument.createElement('div');
      current.dir = 'ltr';
      current.append(...Array.from(root.childNodes));
      root.append(current, root.ownerDocument.createElement('br'));
    }
    root.append(...(hasGmailQuoteContainer ? imported : [wrapGmailQuote(imported)]));
  }
  function extractText(node: Node): string {
    if (node.nodeType === 3) return node.textContent ?? '';
    const tag = node instanceof Element ? node.tagName : '';
    if (tag === 'BR') return '\n';
    const text = Array.from(node.childNodes, extractText).join('');
    return ['DIV', 'P', 'LI'].includes(tag) ? `\n${text}\n` : text;
  }
  return {
    html: root.innerHTML,
    text: [body, sig && extractText(sig).trim(), quotedText].filter(Boolean).join('\n\n'),
    inline: [...inline.values()],
  };
}
