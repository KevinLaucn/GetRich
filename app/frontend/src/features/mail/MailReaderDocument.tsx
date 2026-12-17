import { useCallback, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { mailImageUnavailable, prepareMailReaderDocument } from './mail-reader-document';
import { MailQuote } from './MailMessageBody';
import readerStyles from './mail-reader-document.css?raw';

function renderReader(element: HTMLDivElement, content: HTMLElement, css: string): void {
  const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
  const layout = document.createElement('style');
  layout.textContent = readerStyles;
  const senderFormatting = document.createElement('style');
  senderFormatting.textContent = css;
  const rendered = document.importNode(content, true);
  for (const img of rendered.querySelectorAll('img')) {
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      img.dataset.mailImageFailed = '';
      img.after(mailImageUnavailable(img));
    }, { once: true });
  }
  shadow.replaceChildren(layout, senderFormatting, rendered);
}

export interface MailReaderDocumentProps {
  body?: string | null;
  snippet?: string | null;
  truncated?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  inlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
  sent?: boolean;
  pendingInlineIds?: readonly string[];
}

export function MailReaderDocument({
  body,
  snippet,
  truncated,
  remoteImages,
  inlineImages,
  blockTrackers = true,
  sent = false,
  pendingInlineIds,
}: MailReaderDocumentProps) {
  const [manualLoaded, setManualLoaded] = useState(false);
  const mode =
    remoteImages === 'manual' || remoteImages === 'always' || remoteImages === 'never'
      ? remoteImages
      : remoteImages === true
        ? 'always'
        : 'manual';
  const allowRemote = sent || mode === 'always' || (mode === 'manual' && manualLoaded);
  const prepared = useMemo(() => {
    try {
      return prepareMailReaderDocument(body, {
        remoteImages: allowRemote,
        inlineImages,
        blockTrackers: sent || blockTrackers,
        pendingInlineIds,
      });
    } catch {
      // Incorrect MIME/HTML should not blank the rest of the conversation.
      return null;
    }
  }, [body, allowRemote, inlineImages, blockTrackers, sent, pendingInlineIds]);
  const hasLayout = !!(prepared?.content.childElementCount || prepared?.css);
  const mountBody = useCallback(
    (element: HTMLDivElement | null) => {
      if (element && prepared) renderReader(element, prepared.content, prepared.css);
    },
    [prepared],
  );
  const mountHistory = useCallback(
    (element: HTMLDivElement | null) => {
      if (element && prepared?.history) renderReader(element, prepared.history, prepared.css);
    },
    [prepared],
  );

  return (
    <>
      {mode === 'manual' && !allowRemote && prepared?.withheldExternalImages && (
        <div className="mb-4 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>已阻止加载外链图片</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-auto cursor-pointer p-0 text-xs font-medium text-foreground no-underline hover:bg-transparent hover:text-foreground/80 hover:no-underline"
            onClick={() => setManualLoaded(true)}
          >
            显示图片
          </Button>
        </div>
      )}
      {hasLayout ? (
        <div className="mx-provider-message" ref={mountBody} />
      ) : (
        <p className="mx-message-text mx-provider-message" data-plain>
          {prepared?.content.textContent || snippet || (!prepared && '此邮件的正文格式无法显示。')}
        </p>
      )}
      {prepared?.history && (
        <MailQuote>
          <div className="mx-provider-message" ref={mountHistory} />
        </MailQuote>
      )}
      {truncated && <p role="note">正文过长，此处仅显示前半部分。</p>}
    </>
  );
}
