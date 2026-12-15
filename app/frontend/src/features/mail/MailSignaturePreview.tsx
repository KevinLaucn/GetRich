import { createElement, useMemo, type ReactNode } from 'react';
import { cleanMailSignature } from './mail-signature';

function render(node: Node, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE || !(node instanceof Element)) return null;
  const tag = node.tagName.toLowerCase();
  if (tag === 'br') return <br key={key} />;
  const props =
    tag === 'a'
      ? { key, href: node.getAttribute('href') ?? undefined, target: '_blank', rel: 'noopener noreferrer' }
      : { key };
  return createElement(tag, props, Array.from(node.childNodes, render));
}

export function MailSignaturePreview({ signature }: { signature?: string | null }) {
  const content = useMemo(() => {
    try {
      const body = cleanMailSignature(signature);
      if ((body.textContent ?? '').trim()) return Array.from(body.childNodes, render);
    } catch {
      // Untrusted HTML may be malformed or too deeply nested to preview.
    }
    return '（未填写签名）';
  }, [signature]);
  return <div className="mx-compose-signature-preview">{content}</div>;
}
