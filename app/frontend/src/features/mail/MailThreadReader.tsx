import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  ChevronRight,
  Code2,
  Copy,
  Forward,
  Mail,
  Reply,
  SquareCheckBig,
} from 'lucide-react';
import { ariaShortcut, mailThreadBindings, shortcutHint } from '@/lib/shortcuts/bindings';
import { matchShortcut } from '@/lib/shortcuts/events';
import { useHeightDisclosureMotion } from '@/hooks/use-height-disclosure-motion';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { MailContactIdentityMenu, type MailContactIdentityAction } from './MailContactIdentityMenu';
import {
  MailDate,
  MailFiles,
  MailOpenTrackingIndicator,
  MailTrackingBadge,
  MailTranslationBody,
  MailTranslationFeedback,
  MailTranslateButton,
} from './MailMessageMeta';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { MailMessageBody } from './MailMessageBody';
import { MailReaderDocument, MailReaderPreparationContext } from './MailReaderDocument';
import type { PreparedMailReaderDocument } from './mail-reader-document';
import { MailReaderPreparationCache } from './mail-reader-preparation-cache';
import { splitThreadCards, type MailThreadItem } from './mail-threads';
import type { LocalMailAttachmentEntry } from './mail-local-attachments';
import { useMailTranslation, useMailTranslationPreferences } from './use-mail-translation';
import type { MailTranslationPreferences } from '@/services/mail-translation';

const replyActions: Array<{
  action: 'reply' | 'forward';
  label: string;
  Icon: typeof Reply;
}> = [
  { action: 'reply', label: '回复', Icon: Reply },
  { action: 'forward', label: '转发', Icon: Forward },
];

export interface MailThreadReaderMessage extends MailThreadItem {
  name: string;
  from: string;
  body?: string | null;
  bodyRevision?: string | null;
  html?: string | null;
  truncated?: boolean;
  avatarUrl?: string | null;
  taskAdded?: boolean | string | null;
  tracking?: 'opened' | 'pending' | null;
  translationZh?: string | null;
  quotedText?: string | null;
  editorState?: string | null;
  files?: string[];
  localAttachments?: LocalMailAttachmentEntry[];
  time?: string | null;
  cc?: string | null;
  to?: string;
  date?: string;
  clock?: string;
}

interface MailTranslationSource {
  scope: string;
  accountId: string;
  threadId: string;
}

type RenderMailBody = (message: MailThreadReaderMessage, translation: ReactNode) => ReactNode;
type PrepareMailBody = (message: MailThreadReaderMessage, signal: AbortSignal) => Promise<void>;
type IsMailBodyReady = (message: MailThreadReaderMessage) => boolean;

interface MailThreadCardProps {
  message: MailThreadReaderMessage;
  openInitially: boolean;
  address: string;
  onOpened: (message: MailThreadReaderMessage) => void;
  onAction: (action: string, message: MailThreadReaderMessage, payload?: string) => void;
  readOnly: boolean;
  canRespond: boolean;
  renderBody?: RenderMailBody;
  showTracking?: boolean;
  onViewSource?: (message: MailThreadReaderMessage) => void;
  translationSource?: MailTranslationSource;
  translationPreferences?: MailTranslationPreferences;
  prepareBody?: PrepareMailBody;
  isBodyReady?: IsMailBodyReady;
}

function MailThreadCard({
  message,
  openInitially,
  address,
  onOpened,
  onAction,
  readOnly,
  canRespond,
  renderBody,
  showTracking,
  onViewSource,
  translationSource,
  translationPreferences,
  prepareBody,
  isBodyReady,
}: MailThreadCardProps) {
  const metadataId = useId();
  const translationId = useId();
  const disclosureRef = useRef<HTMLButtonElement | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [open, setOpen] = useState(() => openInitially && (!prepareBody || !!isBodyReady?.(message)));
  const [waiting, setWaiting] = useState(false);
  const translation = useMailTranslation({
    identity: translationSource ? {
      accountId: translationSource.accountId,
      threadId: translationSource.threadId,
      messageId: message.id,
    } : undefined,
    preferences: translationPreferences,
    open: open && message.folder !== '草稿',
    demoText: message.translationZh,
    revision: message.bodyRevision,
  });
  const translationBody = translation.translatedText
    ? <MailTranslationBody text={translation.translatedText} /> : null;
  const opening = useRef<AbortController | null>(null);
  const { surfaceRef: cardRef, openLayoutRef: contentRef, closedLayoutRef: headerRef, captureHeight } =
    useHeightDisclosureMotion(open, metadataOpen);

  function requestOpen() {
    if (!prepareBody || isBodyReady?.(message)) {
      captureHeight();
      setOpen(true);
      onOpened(message);
      return;
    }
    const controller = new AbortController();
    opening.current = controller;
    setWaiting(true);
    // An error is an available state too. The shared body reader renders its
    // actionable error in place instead of leaving a loading indicator stuck.
    const finish = () => {
      if (controller.signal.aborted || opening.current !== controller) return;
      opening.current = null;
      captureHeight();
      setWaiting(false);
      setOpen(true);
      onOpened(message);
    };
    void prepareBody(message, controller.signal).then(finish, finish);
  }

  const requestedInitialOpen = useRef(false);
  useEffect(() => {
    if (openInitially && !open && !requestedInitialOpen.current) {
      requestedInitialOpen.current = true;
      requestOpen();
    }
  });
  useEffect(() => () => {
    opening.current?.abort();
    opening.current = null;
    requestedInitialOpen.current = false;
  }, []);
  const isOwn = message.direction === 'outgoing';
  const display = isOwn ? '我' : message.from;
  const toStr = typeof message.to === 'string' ? message.to : '';
  const to = toStr || address;
  const toMe =
    !isOwn && to.split(',').some((entry) => entry.trim().toLowerCase() === address.toLowerCase());
  const target = toMe ? '我' : message.toName || to;
  const senderAddress = message.fromEmail || (isOwn ? address : '');
  const initials = display
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] ?? '')
    .join('');
  const contactActions: MailContactIdentityAction[] = [
    {
      id: 'copyEmail',
      label: '复制邮箱',
      Icon: Copy,
      disabled: !senderAddress,
      onSelect: () => onAction('contactCopy', message, senderAddress),
    },
    {
      id: 'copyName',
      label: '复制姓名',
      Icon: Copy,
      onSelect: () => onAction('contactCopy', message, message.from),
    },
    {
      id: 'compose',
      label: '写邮件',
      Icon: Mail,
      disabled: !senderAddress,
      onSelect: () => onAction('contactDraft', message, senderAddress),
    },
    {
      id: 'task',
      label: message.taskAdded ? '已关联任务（再建待办）' : '添加为任务',
      Icon: SquareCheckBig,
      onSelect: () => onAction('task', message),
    },
  ];

  function onMessageKey(event: KeyboardEvent<HTMLElement>): void {
    if (readOnly && !canRespond) return;
    const action = matchShortcut(event.nativeEvent, mailThreadBindings);
    if (!action) return;
    event.preventDefault();
    onAction(action, message);
  }

  function onHeaderClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (
      event.defaultPrevented ||
      !(event.target instanceof Element) ||
      !event.currentTarget.contains(event.target) ||
      event.target.closest('button, a, [role="button"]') ||
      !open
    ) {
      return;
    }
    disclosureRef.current?.click();
  }

  return (
    <Collapsible
      ref={cardRef}
      className="mx-thread-card"
      open={open}
      onOpenChange={(nextOpen: boolean) => {
        if (opening.current) {
          opening.current.abort();
          opening.current = null;
          setWaiting(false);
          return;
        }
        if (nextOpen) {
          requestOpen();
          return;
        }
        captureHeight();
        setOpen(false);
        setMetadataOpen(false);
      }}
      onKeyDown={onMessageKey}
    >
      <div ref={contentRef} className="flow-root">
        <div ref={headerRef} className="mx-thread-header workspace-card-surface" data-workspace-row={message.id} onClick={onHeaderClick}>
          <div className="mx-thread-heading">
            <CollapsibleTrigger
              ref={disclosureRef}
              className="mx-thread-trigger"
              aria-label={`${display}：${message.name}`}
              aria-busy={waiting || undefined}
            >
              <span className="mx-thread-sender">
                {isOwn ? (
                  <ChatAvatar
                    identity={senderAddress}
                    initials={initials}
                    avatarSrc={message.avatarUrl ?? undefined}
                    size="sm"
                  />
                ) : (
                  <span className="size-6 shrink-0" aria-hidden="true" />
                )}
                <strong>{display}</strong>
                <span className="mx-thread-direction">发给 {target}</span>
              </span>
              <span className="mx-thread-snippet">
                {waiting ? <span role="status">正在读取正文…</span> : message.body}
              </span>
              <span className="mx-thread-date mx-thread-date-collapsed">
                <MailDate message={message} detailed />
              </span>
            </CollapsibleTrigger>
            <WorkspaceAction
              type="button"
              className="mx-detail-action mx-thread-action mx-thread-meta-toggle"
              aria-label={metadataOpen ? '收起邮件详情' : '展开邮件详情'}
              aria-expanded={metadataOpen}
              aria-controls={metadataId}
              onClick={() => {
                captureHeight();
                setMetadataOpen((visible) => !visible);
              }}
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </WorkspaceAction>
          </div>
          {!isOwn && (
            <MailContactIdentityMenu
              name={display}
              email={senderAddress}
              avatarUrl={message.avatarUrl}
              initials={initials}
              actions={readOnly ? [] : contactActions}
              triggerClassName="mx-thread-contact-trigger"
            />
          )}
          <div className="mx-thread-header-meta">
            <MailTranslateButton translation={translation} controls={translationId} />
            {replyActions.map(({ action, label, Icon }) => (
              <ActionTooltip
                key={action}
                label={label}
                shortcut={canRespond ? shortcutHint(mailThreadBindings[action]) : undefined}
                disabled={!canRespond}
                side="bottom"
                trigger={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="mx-detail-action mx-thread-action mx-privacy-trigger"
                    aria-label={`${label}：${message.name}`}
                    aria-keyshortcuts={
                      canRespond ? ariaShortcut(mailThreadBindings[action]) : undefined
                    }
                    disabled={!canRespond}
                    onClick={() => onAction(action, message)}
                  >
                    <Icon className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
            ))}
            {onViewSource && (
              <ActionTooltip
                label="查看此封邮件原文"
                side="bottom"
                trigger={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="mx-detail-action mx-thread-action mx-privacy-trigger"
                    aria-label={`查看此封邮件原文：${message.name}`}
                    onClick={() => onViewSource(message)}
                  >
                    <Code2 className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
            )}
            {showTracking && <MailOpenTrackingIndicator tracking={message.tracking} />}
            <span className="mx-thread-date mx-thread-date-expanded">
              <MailDate message={message} detailed />
            </span>
          </div>
        </div>
        <CollapsibleContent>
          <div className="mx-thread-content">
            <div id={metadataId} className="mx-thread-meta" hidden={!metadataOpen}>
              <dl className="mx-thread-addresses">
                <div>
                  <dt>发件人</dt>
                  <dd>
                    <strong>{message.from}</strong>
                    {senderAddress && senderAddress !== message.from && <span>{senderAddress}</span>}
                  </dd>
                </div>
                <div>
                  <dt>收件人</dt>
                  <dd>
                    {message.toName && message.toName !== to && <strong>{message.toName}</strong>}
                    <span>{to}</span>
                  </dd>
                </div>
                {typeof message.cc === 'string' && message.cc && (
                  <div>
                    <dt>抄送</dt>
                    <dd>{message.cc}</dd>
                  </div>
                )}
              </dl>
              <div className="mx-thread-meta-date">
                <MailDate message={message} detailed />
                {!readOnly && <MailTrackingBadge message={message} />}
              </div>
            </div>
            <div id={translationId}>
              {renderBody ? renderBody(message, translationBody) : (
                <>
                  {translationBody}
                  <div hidden={Boolean(translationBody)}>
                    {readOnly ? (
                      <MailReaderDocument
                        body={message.html}
                        snippet={message.body}
                        truncated={message.truncated}
                      />
                    ) : (
                      <MailMessageBody
                        message={{
                          ...message,
                          to: message.to ?? '',
                          date: message.date ?? '',
                          clock: message.clock ?? '',
                        }}
                      />
                    )}
                  </div>
                </>
              )}
              <MailTranslationFeedback translation={translation} />
            </div>
            {!renderBody && (
              <MailFiles
                files={message.files}
                localAttachments={message.localAttachments}
                readOnly={readOnly}
              />
            )}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

export interface MailThreadReaderProps {
  messages: MailThreadReaderMessage[];
  focusId?: string | null;
  address: string;
  onOpened?: (message: MailThreadReaderMessage) => void;
  onAction: (action: string, message: MailThreadReaderMessage, payload?: string) => void;
  readOnly?: boolean;
  canRespond?: boolean;
  renderBody?: RenderMailBody;
  showTracking?: boolean;
  onViewSource?: (message: MailThreadReaderMessage) => void;
  translationSource?: MailTranslationSource;
  prepareBody?: PrepareMailBody;
  isBodyReady?: IsMailBodyReady;
}

export function MailThreadReader({
  messages,
  focusId,
  address,
  onOpened,
  onAction,
  readOnly = false,
  canRespond = !readOnly,
  renderBody,
  showTracking,
  onViewSource,
  translationSource,
  prepareBody,
  isBodyReady,
}: MailThreadReaderProps) {
  const { query: preferences } = useMailTranslationPreferences(Boolean(translationSource));
  const [openedIds] = useState(() => new Set(messages.map(({ id }) => id)));
  const { first, middle, last } = splitThreadCards(messages, openedIds);
  const preparationScope = translationSource?.scope ?? messages[0]?.id;
  const preparationCache = useMemo(
    () => new MailReaderPreparationCache<PreparedMailReaderDocument>(),
    [preparationScope],
  );
  const latestId = messages.at(-1)?.id;
  const historicalFocus = focusId && focusId !== latestId ? focusId : null;
  const renderCard = (message: MailThreadReaderMessage) => (
    <MailThreadCard
      key={JSON.stringify([translationSource?.scope, message.id])}
      message={message}
      openInitially={message.id === latestId || message.id === historicalFocus}
      address={address}
      readOnly={readOnly}
      canRespond={canRespond}
      renderBody={renderBody}
      showTracking={showTracking}
      onViewSource={onViewSource}
      translationSource={translationSource}
      translationPreferences={translationSource ? preferences.data : undefined}
      prepareBody={prepareBody}
      isBodyReady={isBodyReady}
      onAction={onAction}
      onOpened={(opened) => onOpened?.(opened)}
    />
  );
  return (
    <MailReaderPreparationContext.Provider value={preparationCache}>
      <section
        className="mx-thread-reader workspace-row-list"
        aria-label={`邮件线程，共 ${messages.length} 封`}
      >

        {first.map(renderCard)}
        {middle.length > 0 && (
          <Collapsible
            className="mx-thread-middle"
            defaultOpen={middle.some(({ id }) => id === focusId)}
          >
            <CollapsibleTrigger className="mx-thread-middle-toggle">
              <span className="mx-thread-middle-show">显示 {middle.length} 封隐藏邮件</span>
              <span className="mx-thread-middle-hide">收起 {middle.length} 封邮件</span>
            </CollapsibleTrigger>
            <AnimatedCollapsibleContent>
              <div className="mx-thread-middle-cards">{middle.map(renderCard)}</div>
            </AnimatedCollapsibleContent>
          </Collapsible>
        )}
        {last.map(renderCard)}
      </section>
    </MailReaderPreparationContext.Provider>
  );
}
