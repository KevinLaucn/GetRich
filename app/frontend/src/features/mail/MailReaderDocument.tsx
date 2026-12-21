import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  mailImageUnavailable,
  prepareMailReaderDocument,
  rememberDecodedMailImage,
  type PreparedMailReaderDocument,
} from './mail-reader-document';
import type { MailReaderPreparationCache } from './mail-reader-preparation-cache';
import { MailQuote } from './MailMessageBody';
import readerStyles from './mail-reader-document.css?raw';

export const MailReaderPreparationContext = createContext<MailReaderPreparationCache<PreparedMailReaderDocument> | null>(null);

const mountedReaderState = new WeakMap<ShadowRoot, { content: HTMLElement; css: string }>();

function renderReader(element: HTMLDivElement, content: HTMLElement, css: string): void {
  const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
  const prev = mountedReaderState.get(shadow);
  if (prev && prev.content === content && prev.css === css) {
    return;
  }
  const layout = document.createElement('style');
  layout.textContent = readerStyles;
  const senderFormatting = document.createElement('style');
  senderFormatting.textContent = css;
  const rendered = document.importNode(content, true);
  const preparedImages = content.querySelectorAll('img');
  rendered.querySelectorAll('img').forEach((img, index) => {
    const source = preparedImages[index];
    if (!(img.complete && img.naturalWidth > 0)) {
      img.dataset.mailImageLoading = '';
    }
    const reveal = () => {
      if (!img.isConnected) return;
      delete img.dataset.mailImageLoading;
    };
    img.addEventListener(
      'load',
      () => {
        if (!source.hasAttribute('data-mail-image-reserved')) {
          rememberDecodedMailImage(source, img);
        }
        reveal();
      },
      { once: true },
    );
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      delete img.dataset.mailImageLoading;
      img.dataset.mailImageFailed = '';
      img.after(mailImageUnavailable(img));
    }, { once: true });
  });
  shadow.replaceChildren(layout, senderFormatting, rendered);
  mountedReaderState.set(shadow, { content, css });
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
  onOpenHistory?: () => void;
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
  onOpenHistory,
}: MailReaderDocumentProps) {
  const [manualLoaded, setManualLoaded] = useState(false);
  const [historyOpened, setHistoryOpened] = useState(false);
  const mode =
    remoteImages === 'manual' || remoteImages === 'always' || remoteImages === 'never'
      ? remoteImages
      : remoteImages === true
        ? 'always'
        : 'manual';
  const allowRemote = mode === 'always' || (mode === 'manual' && (sent || manualLoaded));
  const allowHistoryRemote = historyOpened && (mode === 'always' || (mode === 'manual' && manualLoaded));
  const cache = useContext(MailReaderPreparationContext);
  const prepared = useMemo(() => {
    try {
      const prepare = () => prepareMailReaderDocument(body, {
        remoteImages: allowRemote,
        remoteHistoryImages: allowHistoryRemote,
        inlineImages,
        blockTrackers: sent || blockTrackers,
        pendingInlineIds,
      });
      // The per-thread cache keeps common detached layouts, not CID data.
      if (!cache || !body || (inlineImages && Object.keys(inlineImages).length)) return prepare();
      const policy = JSON.stringify([allowRemote, allowHistoryRemote, sent || blockTrackers, pendingInlineIds]);
      return cache.read(body, policy, prepare);
    } catch {
      // Incorrect MIME/HTML should not blank the rest of the conversation.
      return null;
    }
  }, [body, allowRemote, allowHistoryRemote, inlineImages, blockTrackers, sent, pendingInlineIds, cache]);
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
      {mode === 'manual' && !sent && !allowRemote && prepared?.withheldExternalImages && (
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
        <MailQuote onOpenChange={(open) => {
          if (open && !historyOpened) {
            setHistoryOpened(true);
            onOpenHistory?.();
          }
        }}>
          {historyOpened ? <div className="mx-provider-message" ref={mountHistory} /> : <span />}
        </MailQuote>
      )}
      {truncated && <p role="note">正文过长，此处仅显示前半部分。</p>}
    </>
  );
}
