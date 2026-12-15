import { decodeEditorHtml } from '@/components/editor/rich-text-content';
import { isImageData } from '@/components/editor/RichTextPaste';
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

export function buildCidContent(
  { editorState, body, signature, quotedText, cleanQuotedHtml }: MailCidMessageInput,
  namespace: string,
): { html: string; text: string; inline: MailInlineCidPart[] } {
  const inline = new Map<string, MailInlineCidPart>();
  const root = editorState
    ? decodeEditorHtml(editorState, (src: string) => {
        if (!isImageData(src)) return null;
        let part = inline.get(src);
        if (!part) {
          const [descriptor, data] = src.split(',', 2);
          const contentType = descriptor.slice(5, descriptor.indexOf(';')).toLowerCase();
          const index = inline.size + 1;
          const cid = `${namespace}.${index}@facai.invalid`;
          const extension = contentType.split('/')[1];
          part = { cid, data, contentType, filename: `inline-${index}.${extension}` };
          inline.set(src, part);
        }
        return `cid:${part.cid}`;
      })
    : document.implementation.createHTMLDocument('').body;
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
  if (quotedText) {
    const quote = root.ownerDocument.createElement('blockquote');
    quotedText.split(/\r?\n/).forEach((line, index) => {
      if (index) quote.append(root.ownerDocument.createElement('br'));
      quote.append(line);
    });
    root.append(quote);
  }
  if (cleanQuotedHtml) {
    const quote = root.ownerDocument.createElement('blockquote');
    quote.append(
      ...Array.from(cleanQuotedHtml.childNodes, (node) => root.ownerDocument.importNode(node, true)),
    );
    root.append(quote);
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
