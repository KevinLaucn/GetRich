import { createElement, useEffect, useMemo, useState } from 'react';
import { cleanRichHtml } from '@/components/editor/safe-rich-html';
import { Download, Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { ActionTooltip } from '@/components/common/ActionTooltip';

export function MailQuote({ quotedText, children }) {
  const [open, setOpen] = useState(false);
  const quote = quotedText?.trim();
  const label = open ? '隐藏引用文本' : '显示引用文本';

  return quote || children ? (
    <Collapsible className="mx-mail-quote" onOpenChange={setOpen}>
      <ActionTooltip
        label={label}
        side="bottom"
        trigger={
          <CollapsibleTrigger
            className="mx-detail-action mx-thread-action mx-mail-quote-toggle"
            aria-label={label}
          >
            <Ellipsis className="size-3.5" aria-hidden="true" />
          </CollapsibleTrigger>
        }
      />
      <AnimatedCollapsibleContent>
        {children || <blockquote className="mx-mail-quoted-text">{quote}</blockquote>}
      </AnimatedCollapsibleContent>
    </Collapsible>
  ) : null;
}

function richNodes(node, key) {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  const tag = node.tagName.toLowerCase();
  const props = { key };
  if (node.style?.length) {
    props.style = Object.fromEntries(Array.from(node.style, (property) => [
      property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()),
      node.style.getPropertyValue(property),
    ]));
  }
  if (tag === 'img') {
    props.src = node.getAttribute('src');
    props.alt = node.getAttribute('alt');
    props.className = 'mx-compose-pasted-image';
    props.loading = 'lazy';
    props.decoding = 'async';
    props.referrerPolicy = 'no-referrer';
  } else if (tag === 'a') {
    props.href = node.getAttribute('href');
    props.target = '_blank';
    props.rel = 'noopener noreferrer';
  } else if (tag === 'li' && node.style.listStyleType === 'none') {
    props.style = { listStyleType: 'none' };
  } else if (tag === 'td' || tag === 'th') {
    props.colSpan = node.getAttribute('colspan') ?? undefined;
    props.rowSpan = node.getAttribute('rowspan') ?? undefined;
  }
  return createElement(
    tag,
    props,
    ...(['img', 'br', 'hr'].includes(tag) ? [] : Array.from(node.childNodes, richNodes)),
  );
}

function LocalRichBody({ body, editorState }) {
  const [rich, setRich] = useState(null);
  useEffect(() => {
    let active = true;
    import('./mail-rich-content')
      .then(({ localRichBody }) => {
        if (active) {
          const children = Array.from(localRichBody(editorState).childNodes, richNodes);
          setRich({ editorState, children });
        }
      })
      .catch(() => {
        // Malformed or legacy editor data must not hide the plain-text body.
      });
    return () => {
      active = false;
    };
  }, [editorState]);
  return rich?.editorState === editorState ? (
    <div className="mx-rich-message">{rich.children}</div>
  ) : (
    <p className="mx-message-text">{body}</p>
  );
}

function remoteImageSource(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    // Exclude the app origin, literal IPs and common non-public DNS suffixes.
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.port && url.port !== '443') || !host.includes('.') ||
        host === window.location.hostname || /^[\d.]+$/.test(host) ||
        /\.(localhost|local|internal|test|invalid|example|lan|home|onion|arpa)$/.test(host)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function ProviderMailBody({ body, snippet, truncated, remoteImages = false, inlineImages }) {
  const rendered = useMemo(() => {
    // Parse detached, keep only allowed markup, and never pass through an image source.
    try {
      const { clean, omittedImage } = cleanRichHtml(body ?? '', {
        keepMailLayout: true,
        imageSource: (src) => {
          if (src.startsWith('cid:')) return inlineImages?.[src.slice(4).replace(/^<|>$/g, '')];
          if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(src) && src.length <= 2_800_000)
            return src;
          return remoteImages ? remoteImageSource(src) : null;
        },
      });
      return { nodes: clean.body.hasChildNodes() ? Array.from(clean.body.childNodes, richNodes) : snippet,
        plain: !clean.body.childElementCount, omittedImage };
    } catch {
      return { nodes: '此邮件的正文格式无法显示。', omittedImage: false };
    }
  }, [body, snippet, remoteImages, inlineImages]);
  return (
    <>
      <div className="mx-rich-message mx-message-text mx-provider-message"
        data-plain={rendered.plain || undefined}>{rendered.nodes}</div>
      {rendered.omittedImage && <small>{remoteImages ? '部分图片无法加载。' : '邮件图片默认不加载。'}</small>}
      {truncated && <p role="note">正文过长，此处仅显示前半部分。</p>}
    </>
  );
}

function MailEmlButton({ message }) {
  const [state, setState] = useState('idle');
  async function exportEml() {
    setState('busy');
    try {
      const { downloadLocalEml } = await import('./mail-mime');
      await downloadLocalEml(message);
      setState('idle');
    } catch {
      setState('error');
    }
  }
  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={exportEml}
        disabled={state === 'busy'}
      >
        <Download aria-hidden="true" /> 下载邮件样本 (.eml)
      </Button>
      {state === 'error' && <p role="status">无法生成邮件样本，请检查草稿或本地附件。</p>}
    </>
  );
}

export function MailMessageBody({ message }) {
  const { body, quotedText, editorState } = message;
  const rich = message.direction === 'outgoing' && editorState;
  return (
    <>
      {rich ? (
        <LocalRichBody body={body} editorState={editorState} />
      ) : (
        <p className="mx-message-text">{body}</p>
      )}
      <MailQuote quotedText={quotedText} />
      {rich && message.fromEmail && <MailEmlButton key={message.id} message={message} />}
    </>
  );
}
