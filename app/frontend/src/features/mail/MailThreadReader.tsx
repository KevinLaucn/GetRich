import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ChevronRight,
  Code2,
  Copy,
  FileText,
  Forward,
  Languages,
  Mail,
  MoreHorizontal,
  Paperclip,
  Reply,
  SquareCheckBig,
  Trash2,
} from 'lucide-react';
import { mailThreadBindings } from '@/lib/shortcuts/bindings';
import { matchShortcut } from '@/lib/shortcuts/events';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { addressKey, mailRecipients } from './mail-recipients';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import type { MailAccountMenuOption } from './MailAccountMenu';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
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
  MailTranslateButton,
} from './MailMessageMeta';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { DateTimeText } from '@/components/common/datetime';
import { draftPreviewSnippet, type MailDraftIndexRow } from './local-mail-drafts';
import { MailMessageBody } from './MailMessageBody';
import { MailReaderDocument, MailReaderPreparationContext } from './MailReaderDocument';
import type { MailReaderSource } from './mail-reader-document';
import { MailReaderPreparationCache } from './mail-reader-preparation-cache';
import { mailReplySubjectKey, splitThreadCards, type MailThreadItem } from './mail-threads';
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
  trackingOpenedAt?: string | null;
  trackingAccount?: string;
  sent?: boolean | null;
  optimisticStatus?: 'sending' | 'unconfirmed' | 'sent_syncing' | null;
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

type RenderMailBody = (
  message: MailThreadReaderMessage,
  translationText: string | null,
  active: boolean,
) => ReactNode;

interface MailThreadCardProps {
  message: MailThreadReaderMessage;
  showMessageSubject: boolean;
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
}

function MailThreadCard({
  message,
  showMessageSubject,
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
}: MailThreadCardProps) {
  const metadataId = useId();
  const translationId = useId();
  const disclosureRef = useRef<HTMLButtonElement | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [open, setOpen] = useState(openInitially);
  const [everOpened, setEverOpened] = useState(openInitially);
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
  const translationText = translation.translatedText ?? null;

  function requestOpen() {
    setEverOpened(true);
    setOpen(true);
    onOpened(message);
  }

  const requestedInitialOpen = useRef(false);
  useEffect(() => {
    if (openInitially && !requestedInitialOpen.current) {
      requestedInitialOpen.current = true;
      onOpened(message);
    }
  }, [message, onOpened, openInitially]);
  const isOptimistic = Boolean(message.optimisticStatus) || message.id.startsWith('optimistic:');
  const isOwn = message.direction === 'outgoing';
  const display = isOwn ? '我' : message.from;
  const toStr = typeof message.to === 'string' ? message.to : '';
  const to = toStr || address;
  const toMe =
    !isOwn &&
    mailRecipients(to).some((entry) => addressKey(entry) === address.toLowerCase());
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
    ...(isOptimistic
      ? []
      : [
          {
            id: 'task',
            label: message.taskAdded ? '已关联任务（再建待办）' : '添加为任务',
            Icon: SquareCheckBig,
            onSelect: () => onAction('task', message),
          },
        ]),
  ];

  function onMessageKey(event: KeyboardEvent<HTMLElement>): void {
    if (isOptimistic || (readOnly && !canRespond)) return;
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
      event.target.closest('button, a, [role="button"], [role="menuitem"], [data-slot="dropdown-menu-content"]')
    ) {
      return;
    }
    disclosureRef.current?.click();
  }

  return (
    <Collapsible
      className="mx-thread-card"
      open={open}
      onOpenChange={(nextOpen: boolean) => {
        if (nextOpen) {
          requestOpen();
          return;
        }
        setOpen(false);
        setMetadataOpen(false);
      }}
      onKeyDown={onMessageKey}
    >
      <div className="flow-root">
        <div className="mx-thread-header" data-workspace-row={message.id} onClick={onHeaderClick}>
          <div className="mx-thread-heading">
            <CollapsibleTrigger
              ref={disclosureRef}
              className="mx-thread-trigger"
              aria-label={`${display}：${message.name}`}
            >
              <span className="mx-thread-sender">
                {isOwn ? (
                  <ContactAvatar
                    identity={senderAddress}
                    initials={initials}
                    avatarSrc={message.avatarUrl ?? undefined}
                    size="sm"
                  />
                ) : (
                  <span className="size-6 shrink-0" aria-hidden="true" />
                )}
                <strong>{display}</strong>
                <span className="mx-thread-direction" aria-hidden={!open || undefined}>
                  发给 {target}
                </span>
              </span>
              <span className="mx-thread-snippet" aria-hidden={open || undefined}>
                {message.body}
              </span>
            </CollapsibleTrigger>
            <WorkspaceAction
              type="button"
              className="mx-detail-action mx-thread-action mx-thread-meta-toggle"
              tabIndex={open ? 0 : -1}
              aria-hidden={!open || undefined}
              aria-label={metadataOpen ? '收起邮件详情' : '展开邮件详情'}
              aria-expanded={metadataOpen}
              aria-controls={metadataId}
              onClick={() => {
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
          <div className="mx-thread-header-actions">
            <div className="mx-thread-header-meta">
              <div className="mx-thread-header-extras" aria-hidden={!open || undefined}>
                {!isOptimistic && (
                  <MailTranslateButton translation={translation} controls={translationId} />
                )}
                {isOptimistic ? (
                  <RecordStatusBadge
                    tone={message.optimisticStatus === 'unconfirmed' ? 'amber' : 'neutral'}
                  >
                    {message.optimisticStatus === 'unconfirmed'
                      ? '待确认'
                      : message.optimisticStatus === 'sent_syncing'
                        ? '已受理，等待同步'
                        : '发送中'}
                  </RecordStatusBadge>
                ) : null}
              </div>
              {showTracking && !isOptimistic && (
                <MailOpenTrackingIndicator
                  tracking={message.tracking}
                  openedAt={message.trackingOpenedAt}
                  account={message.trackingAccount}
                  receiptRef={message.sent || message.tracking ? message.id : undefined}
                  showLabel
                />
              )}
              <span className="mx-thread-date">
                <MailDate message={message} detailMode={open ? 'detail' : 'date'} />
              </span>
            </div>
            {!isOptimistic && (canRespond || Boolean(onViewSource)) && (
              <div className="mx-thread-more">
                <DropdownMenu>
                  <ActionTooltip
                    label="更多操作"
                    trigger={
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className="mx-detail-action mx-thread-action mx-privacy-trigger"
                            aria-label={`更多操作：${message.name}`}
                          >
                            <MoreHorizontal className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
                          </Button>
                        }
                      />
                    }
                  />
                  <WorkspaceMenuContent align="end">
                    {replyActions.map(({ action, label, Icon }) => (
                      <WorkspaceMenuItem
                        key={action}
                        disabled={!canRespond}
                        onClick={() => onAction(action, message)}
                      >
                        <Icon aria-hidden="true" />
                        <span>{label}</span>
                      </WorkspaceMenuItem>
                    ))}
                    {translation.available && translation.canRetry && (
                      <WorkspaceMenuItem onClick={translation.retry}>
                        <Languages aria-hidden="true" />
                        <span>重新翻译</span>
                      </WorkspaceMenuItem>
                    )}
                    {onViewSource && (
                      <WorkspaceMenuItem onClick={() => onViewSource(message)}>
                        <Code2 aria-hidden="true" />
                        <span>查看此封邮件原文</span>
                      </WorkspaceMenuItem>
                    )}
                  </WorkspaceMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
        </div>
        <AnimatedCollapsibleContent keepMounted={everOpened}>
          <div className="mx-thread-content">
            {showMessageSubject && (
              <div className="mx-thread-message-subject">
                <span>邮件主题</span>
                <strong>{message.name}</strong>
              </div>
            )}
            <div id={metadataId} className="mx-thread-meta" hidden={!metadataOpen}>
              <dl className="mx-thread-addresses">
                <div>
                  <dt>主题</dt>
                  <dd>{message.name}</dd>
                </div>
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
                <MailDate message={message} detailMode="full" />
                {!readOnly && !isOptimistic && <MailTrackingBadge message={message} />}
              </div>
            </div>
            <div id={translationId}>
              {renderBody ? renderBody(message, translationText, open) : (
                readOnly ? (
                  <MailReaderDocument
                    body={message.html}
                    snippet={message.body}
                    truncated={message.truncated}
                    mediaEnabled={open}
                    translatedText={translationText}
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
                )
              )}
            </div>
            {!renderBody && (
              <MailFiles
                files={message.files}
                localAttachments={message.localAttachments}
                readOnly={readOnly}
              />
            )}
          </div>
        </AnimatedCollapsibleContent>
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
  conversationTitle?: string;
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
  conversationTitle,
}: MailThreadReaderProps) {
  const { query: preferences } = useMailTranslationPreferences(Boolean(translationSource));
  const [openedIds] = useState(() => new Set(messages.map(({ id }) => id)));
  // Expanding the middle group is a one-way reveal for this reader visit.
  const [middleRevealed, setMiddleRevealed] = useState(false);
  const { first, middle, last } = splitThreadCards(messages, openedIds);
  const middleOpen = middleRevealed || middle.some(({ id }) => id === focusId);
  const preparationScope = translationSource?.scope ?? messages[0]?.id;
  const preparationCache = useMemo(
    () => new MailReaderPreparationCache<MailReaderSource>(),
    [preparationScope],
  );
  const latestId = messages.at(-1)?.id;
  const originalSubject = mailReplySubjectKey(messages[0]?.name ?? '');
  const historicalFocus = focusId && focusId !== latestId ? focusId : null;
  const renderCard = (message: MailThreadReaderMessage) => (
    <MailThreadCard
      key={JSON.stringify([translationSource?.scope, message.id])}
      message={message}
      showMessageSubject={Boolean(message.name) &&
        mailReplySubjectKey(message.name) !== originalSubject &&
        mailReplySubjectKey(message.name) !== mailReplySubjectKey(conversationTitle ?? '')}
      openInitially={message.id === latestId || message.id === historicalFocus}
      address={address}
      readOnly={readOnly}
      canRespond={canRespond}
      renderBody={renderBody}
      showTracking={showTracking}
      onViewSource={onViewSource}
      translationSource={translationSource}
      translationPreferences={translationSource ? preferences.data : undefined}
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
            open={middleOpen}
            onOpenChange={(open: boolean) => {
              if (open) setMiddleRevealed(true);
            }}
          >
            {!middleOpen && (
              <CollapsibleTrigger className="mx-thread-middle-toggle">
                <span>显示 {middle.length} 封隐藏邮件</span>
              </CollapsibleTrigger>
            )}
            <CollapsibleContent>
              <div className="mx-thread-middle-cards">{middle.map(renderCard)}</div>
            </CollapsibleContent>
          </Collapsible>
        )}
        {last.map(renderCard)}
      </section>
    </MailReaderPreparationContext.Provider>
  );
}

export interface MailThreadDraftCardsProps {
  drafts: readonly MailDraftIndexRow[];
  replyIdentity: MailAccountMenuOption;
  canReply?: boolean;
  replying?: boolean;
  onQuickReply?: () => void;
  onResume: (draft: MailDraftIndexRow) => void;
  onDelete: (draft: MailDraftIndexRow) => void;
}

export function MailThreadDraftCards({
  drafts,
  replyIdentity,
  canReply = false,
  replying = false,
  onQuickReply,
  onResume,
  onDelete,
}: MailThreadDraftCardsProps) {
  const showQuickReply = drafts.length === 0 && canReply && !replying && Boolean(onQuickReply);
  if (!drafts.length && !showQuickReply) return null;
  return (
    <div className="mx-thread-drafts" aria-label={drafts.length ? '未发送的回复草稿' : '快捷回复'}>
      {drafts.map((item) => {
        const snippet = draftPreviewSnippet(item) || '（无正文）';
        const { attachmentCount } = item;
        const timestampSec = Math.floor(item.updatedAt / 1000);
        return (
          <div
            key={item.id}
            role="button"
            tabIndex={0}
            className="mx-thread-draft-card"
            aria-label={`继续编辑草稿：${snippet}`}
            onClick={() => onResume(item)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onResume(item);
              }
            }}
          >
            <div className="mx-thread-draft-main">
              <span className="mx-thread-draft-badge">
                <FileText className="size-3.5" aria-hidden="true" />
                <span>草稿</span>
              </span>
              <span className="mx-thread-draft-snippet">{snippet}</span>
            </div>
            <div className="mx-thread-draft-meta">
              {attachmentCount > 0 && (
                <span className="mx-thread-draft-attach" aria-label={`${attachmentCount} 个附件`}>
                  <Paperclip className="size-3.25" aria-hidden="true" />
                  <span>{attachmentCount}</span>
                </span>
              )}
              <span className="mx-thread-draft-time">
                <DateTimeText value={timestampSec} mode="compact" />
              </span>
              <ActionTooltip
                label="删除草稿"
                trigger={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="mx-detail-action mx-thread-action"
                    aria-label="删除草稿"
                    disabled={Boolean(item.sendIntent)}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDelete(item);
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                }
              />
            </div>
          </div>
        );
      })}
      {showQuickReply && (
        <ActionTooltip
          label={`回复邮箱：${replyIdentity.email}`}
          trigger={
            <WorkspaceAction
              type="button"
              className="mx-thread-reply-prompt"
              aria-label={`回复…（邮箱：${replyIdentity.email}）`}
              onClick={onQuickReply}
            >
              <ContactAvatar
                identity={replyIdentity.email}
                initials={replyIdentity.initial}
                avatarSrc={replyIdentity.avatarUrl}
                avatarPending={replyIdentity.avatarPending}
                size="sm"
                className="shrink-0"
              />
              <span>回复…</span>
            </WorkspaceAction>
          }
        />
      )}
    </div>
  );
}

/** Keep the top visible reading line anchored when the scroll container width changes. */
export function useMailReadingScrollAnchor(
  scrollRef: RefObject<HTMLElement | null>,
  activeKey: string | undefined,
): void {
  useEffect(() => {
    const container = scrollRef.current;
    if (!activeKey || !container || typeof ResizeObserver !== 'function') return;

    let anchor: { element: Element; topOffset: number } | null = null;
    let lastWidth = container.clientWidth;
    let widthChangedAt = -Infinity;
    let adjusting = false;

    const captureAnchor = () => {
      if (container.scrollTop <= 0) {
        anchor = null;
        return;
      }
      const containerTop = container.getBoundingClientRect().top;
      const candidates = container.querySelectorAll(
        '.mx-thread-card[data-open] p, .mx-thread-card[data-open] li, .mx-thread-card[data-open] blockquote, .mx-thread-card, .mx-letter h1',
      );
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0) continue;
        if (rect.bottom > containerTop + 8) {
          anchor = { element: el, topOffset: rect.top - containerTop };
          return;
        }
      }
      anchor = null;
    };

    const restoreAnchor = () => {
      if (!anchor || !anchor.element.isConnected) return;
      const containerTop = container.getBoundingClientRect().top;
      const currentOffset = anchor.element.getBoundingClientRect().top - containerTop;
      const delta = currentOffset - anchor.topOffset;
      if (Math.abs(delta) >= 0.5) {
        adjusting = true;
        container.scrollTop += delta;
        requestAnimationFrame(() => {
          adjusting = false;
        });
      }
    };

    const markUserScrollIntent = () => {
      widthChangedAt = -Infinity;
      captureAnchor();
    };

    const onScroll = () => {
      if (adjusting) return;
      // Ignore browser scroll clamping triggered by width changes during panel transitions.
      if (container.clientWidth !== lastWidth || performance.now() - widthChangedAt < 320) {
        restoreAnchor();
        return;
      }
      captureAnchor();
    };

    const onResize = () => {
      const nextWidth = container.clientWidth;
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      widthChangedAt = performance.now();
      if (!anchor || !anchor.element.isConnected) {
        captureAnchor();
        return;
      }
      restoreAnchor();
    };

    captureAnchor();
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', markUserScrollIntent, { passive: true });
    container.addEventListener('touchstart', markUserScrollIntent, { passive: true });
    container.addEventListener('pointerdown', markUserScrollIntent, { passive: true });
    const observer = new ResizeObserver(onResize);
    observer.observe(container);
    return () => {
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('wheel', markUserScrollIntent);
      container.removeEventListener('touchstart', markUserScrollIntent);
      container.removeEventListener('pointerdown', markUserScrollIntent);
      observer.disconnect();
    };
  }, [activeKey, scrollRef]);
}
