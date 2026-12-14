import { cleanRichHtml } from '@/components/editor/safe-rich-html';

export const maxMailboxSignatureBytes = 4096;

export function cleanMailSignature(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (/<\/?[a-z][^>]*>/i.test(input)) return cleanRichHtml(input).clean.body;
  const { body } = document.implementation.createHTMLDocument('');
  if (input) {
    input.split(/\r?\n/).forEach((line, index) => {
      if (index) body.append(body.ownerDocument.createElement('br'));
      body.append(line);
    });
  }
  return body;
}

export function signatureEditorValue(value) {
  const body = cleanMailSignature(value);
  const root = body.childNodes.length === 1 && body.firstChild.nodeName === 'P'
    ? body.firstChild
    : body;
  if (root.querySelector(':not(br)')) return body.innerHTML;
  return Array.from(root.childNodes, (node) => (node.nodeName === 'BR' ? '\n' : node.textContent)).join('');
}

export function serializeMailSignature(value) {
  const body = cleanMailSignature(value);
  if (!body.textContent.trim()) return '';
  // A bare escaped text line would be mistaken for a new plain-text input
  // when reopened. Give it a paragraph to make the exported HTML unambiguous.
  if (!body.querySelector('*')) {
    const paragraph = body.ownerDocument.createElement('p');
    paragraph.append(...body.childNodes);
    body.append(paragraph);
  }
  return body.innerHTML;
}
