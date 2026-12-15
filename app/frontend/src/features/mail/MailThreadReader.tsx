import {
  useEffect,
  useId,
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
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { ListGlide } from '@/components/common/ListGlide';
import { MailContactIdentityMenu, type MailContactIdentityAction } from './MailContactIdentityMenu';
import { useListGlide } from '@/hooks/useListGlide';
import {
  MailDate,
  MailFiles,
  MailOpenTrackingIndicator,
  MailTrackingBadge,
  MailTranslateButton,
} from './MailMessageMeta';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { MailMessageBody } from './MailMessageBody';
import { MailReaderDocument } from './MailReaderDocument';
import { splitThreadCards, type MailThreadItem } from './mail-threads';
import type { LocalMailAttachmentEntry } from './mail-local-attachments';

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

function useCardResizeMotion() {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    const card = cardRef.current;
    const content = contentRef.current;
    if (!card || !content || typeof ResizeObserver === 'undefined') return;

    let previousHeight = content.getBoundingClientRect().height;
    let previousWidth = content.getBoundingClientRect().width;
    let animating = false;

    const cancel = () => {
      if (animRef.current) {
        animRef.current.cancel();
        animRef.current = null;
      }
      animating = false;
    };

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const height = entry.contentRect.height;
      const width = entry.contentRect.width;
      const fromHeight = previousHeight;
      const widthChanged = Math.abs(width - previousWidth) > 1;
      previousHeight = height;
      previousWidth = width;

      if (widthChanged) {
        cancel();
        return;
      }
      if (Math.abs(height - fromHeight) < 1) return;

      const style = getComputedStyle(card);
      const chrome =
        Number.parseFloat(style.paddingTop) +
        Number.parseFloat(style.paddingBottom) +
        Number.parseFloat(style.borderTopWidth) +
        Number.parseFloat(style.borderBottomWidth);
      const from = animating ? card.getBoundingClientRect().height : fromHeight + chrome;
      cancel();

      if (!card.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return;
      }

      animating = true;
      const animation = card.animate(
        [
          { height: `${from}px`, overflow: 'clip', boxSizing: 'border-box' },
          { height: `${height + chrome}px`, overflow: 'clip', boxSizing: 'border-box' },
        ],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' },
      );
      animRef.current = animation;
      const cleanup = () => {
        if (animRef.current === animation) {
          animRef.current = null;
          animating = false;
        }
        animation.cancel();
      };
      animation.onfinish = cleanup;
    });

    observer.observe(content);
    return () => {
      observer.disconnect();
      cancel();
    };
  }, []);

  return { cardRef, contentRef };
}

interface MailThreadCardProps {
  message: MailThreadReaderMessage;
  openInitially: boolean;
  address: string;
  onOpened: (message: MailThreadReaderMessage) => void;
  onAction: (action: string, message: MailThreadReaderMessage, payload?: string) => void;
  readOnly: boolean;
  canRespond: boolean;
  renderBody?: (message: MailThreadReaderMessage) => ReactNode;
  showTracking?: boolean;
  onViewSource?: (message: MailThreadReaderMessage) => void;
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
}: MailThreadCardProps) {
  const metadataId = useId();
  const disclosureRef = useRef<HTMLButtonElement | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const { cardRef, contentRef } = useCardResizeMotion();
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
      label: message.taskAdded ? '移除本地待办' : '添加本地待办',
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
      disclosureRef.current?.getAttribute('aria-expanded') !== 'true'
    ) {
      return;
    }
    disclosureRef.current.click();
  }

  return (
    <Collapsible
      ref={cardRef}
      className="mx-thread-card"
      defaultOpen={openInitially}
      onOpenChange={(open: boolean) => {
        if (open) onOpened(message);
        else setMetadataOpen(false);
      }}
      onKeyDown={onMessageKey}
    >
      <div ref={contentRef} className="flow-root">
        <div className="mx-thread-header workspace-card-surface" data-glide-row={message.id} onClick={onHeaderClick}>
          <div className="mx-thread-heading">
            <CollapsibleTrigger
              ref={disclosureRef}
              className="mx-thread-trigger"
              aria-label={`${display}：${message.name}`}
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
              <span className="mx-thread-snippet">{message.body}</span>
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
              onClick={() => setMetadataOpen((open) => !open)}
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
            {!readOnly && <MailTranslateButton message={message} />}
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
            {renderBody ? (
              renderBody(message)
            ) : readOnly ? (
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
  renderBody?: (message: MailThreadReaderMessage) => ReactNode;
  showTracking?: boolean;
  onViewSource?: (message: MailThreadReaderMessage) => void;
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
}: MailThreadReaderProps) {
  const glide = useListGlide(focusId, {
    isRowEligible: (row) => !row.closest('.mx-thread-card[data-open]'),
  });
  const [openedIds] = useState(() => new Set(messages.map(({ id }) => id)));
  const { first, middle, last } = splitThreadCards(messages, openedIds);
  const historicalFocus = focusId !== messages.at(-1)?.id ? focusId : null;
  const renderCard = (message: MailThreadReaderMessage) => (
    <MailThreadCard
      key={message.id}
      message={message}
      openInitially={message.id === historicalFocus}
      address={address}
      readOnly={readOnly}
      canRespond={canRespond}
      renderBody={renderBody}
      showTracking={showTracking}
      onViewSource={onViewSource}
      onAction={onAction}
      onOpened={(opened) => {
        glide.clearHover();
        onOpened?.(opened);
      }}
    />
  );
  return (
    <section
      className="mx-thread-reader glide-list glide-navigation"
      aria-label={`邮件线程，共 ${messages.length} 封`}
      {...glide.bindings}
    >
      <ListGlide hover={glide.hover} />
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
  );
}
