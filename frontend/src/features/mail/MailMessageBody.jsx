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

export function MailQuote({ quotedText }) {
  const [open, setOpen] = useState(false);
  const quote = quotedText?.trim();
  const label = open ? '隐藏引用文本' : '显示引用文本';

  return quote ? (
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
        <blockquote className="mx-mail-quoted-text">{quote}</blockquote>
      </AnimatedCollapsibleContent>
    </Collapsible>
  ) : null;
}

function richNodes(node, key) {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  const tag = node.tagName.toLowerCase();
  const props = { key };
  if (tag === 'img') {
    props.src = node.getAttribute('src');
    props.alt = node.getAttribute('alt');
    props.className = 'mx-compose-pasted-image';
  } else if (tag === 'a') {
    props.href = node.getAttribute('href');
    props.target = '_blank';
    props.rel = 'noopener noreferrer';
  } else if (tag === 'li' && node.style.listStyleType === 'none') {
    props.style = { listStyleType: 'none' };
  }
  return createElement(
    tag,
    props,
    ...(tag === 'img' || tag === 'br' ? [] : Array.from(node.childNodes, richNodes)),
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

export function ProviderMailBody({ body, truncated }) {
  const rendered = useMemo(() => {
    // Parse detached, keep only allowed markup, and never pass through an image source.
    try {
      const { clean, omittedImage } = cleanRichHtml(body);
      return { nodes: Array.from(clean.body.childNodes, richNodes), omittedImage };
    } catch {
      return { nodes: '此邮件的正文格式无法显示。', omittedImage: false };
    }
  }, [body]);
  return (
    <>
      <div className="mx-rich-message mx-message-text">{rendered.nodes}</div>
      {rendered.omittedImage && <small>邮件图片默认不加载。</small>}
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
