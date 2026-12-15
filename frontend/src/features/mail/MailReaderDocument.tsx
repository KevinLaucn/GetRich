import { useCallback, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { prepareMailReaderDocument } from './mail-reader-document';
import { MailQuote } from './MailMessageBody';
import readerStyles from './mail-reader-document.css?raw';

function renderReader(element: HTMLDivElement, content: HTMLElement, css: string): void {
  const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
  const layout = document.createElement('style');
  layout.textContent = readerStyles;
  const senderFormatting = document.createElement('style');
  senderFormatting.textContent = css;
  shadow.replaceChildren(layout, senderFormatting, document.importNode(content, true));
}

export interface MailReaderDocumentProps {
  body?: string | null;
  snippet?: string | null;
  truncated?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  inlineImages?: Record<string, string | null | undefined>;
  blockTrackers?: boolean;
}

export function MailReaderDocument({
  body,
  snippet,
  truncated,
  remoteImages,
  inlineImages,
  blockTrackers = true,
}: MailReaderDocumentProps) {
  const [manualLoaded, setManualLoaded] = useState(false);
  const mode =
    remoteImages === 'manual' || remoteImages === 'always' || remoteImages === 'never'
      ? remoteImages
      : remoteImages === true
        ? 'always'
        : 'manual';
  const allowRemote =
    mode === 'always' || ((mode === 'never' || mode === 'manual') && manualLoaded);
  const prepared = useMemo(() => {
    try {
      return prepareMailReaderDocument(body, {
        remoteImages: allowRemote,
        inlineImages,
        blockTrackers,
      });
    } catch {
      // Incorrect MIME/HTML should not blank the rest of the conversation.
      return null;
    }
  }, [body, allowRemote, inlineImages, blockTrackers]);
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

  const blockedTrackersCount = prepared?.blockedTrackers ?? 0;

  return (
    <>
      {(prepared?.omittedImage || blockedTrackersCount > 0) && (
        <div className="mb-4 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {prepared?.omittedImage && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <span>{allowRemote ? '部分图片无法加载。' : '已阻止加载外链图片'}</span>
              {!allowRemote && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-auto cursor-pointer p-0 text-xs font-medium text-foreground no-underline hover:bg-transparent hover:text-foreground/80 hover:no-underline"
                  onClick={() => setManualLoaded(true)}
                >
                  加载外链图片
                </Button>
              )}
            </span>
          )}
          {prepared?.omittedImage && blockedTrackersCount > 0 && <span aria-hidden="true">·</span>}
          {blockedTrackersCount > 0 && (
            <span>已拦截 {blockedTrackersCount} 个邮件追踪像素</span>
          )}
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
