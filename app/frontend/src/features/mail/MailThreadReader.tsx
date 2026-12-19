import {
  useEffect,
  useId,
  useLayoutEffect,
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
import { MailContactIdentityMenu, type MailContactIdentityAction } from './MailContactIdentityMenu';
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

interface MailTranslationSource {
  scope: string;
  readText: (message: MailThreadReaderMessage, signal: AbortSignal) => Promise<string>;
}

function useCardDisclosureMotion(open: boolean, metadataOpen: boolean) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const fromRef = useRef<number | null>(null);

  function captureHeight() {
    const card = cardRef.current;
    if (!card?.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // In an interruption start at the current on-screen height, not the old destination.
    fromRef.current = card.getBoundingClientRect().height;
  }

  useLayoutEffect(() => {
    const from = fromRef.current;
    fromRef.current = null;
    if (from === null) return;
    animRef.current?.cancel();
    animRef.current = null;

    const card = cardRef.current;
    const content = open ? contentRef.current : headerRef.current;
    if (!card || !content || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const style = getComputedStyle(card);
    const chrome =
      Number.parseFloat(style.paddingBlockStart) +
      Number.parseFloat(style.paddingBlockEnd) +
      Number.parseFloat(style.borderBlockStartWidth) +
      Number.parseFloat(style.borderBlockEndWidth);
    const to = content.getBoundingClientRect().height + chrome;
    if (Math.abs(to - from) < 1) return;

    // Match Macro's in-flow card disclosure; async body/image resizes never start it.
    const durationValue = style.getPropertyValue('--motion-mail-disclosure-duration').trim();
    const duration = Number.parseFloat(durationValue) * (durationValue.endsWith('ms') ? 1 : 1000);
    if (!Number.isFinite(duration) || duration <= 0) return;
    const animation = card.animate(
      [
        { height: `${from}px`, overflow: 'clip', boxSizing: 'border-box' },
        { height: `${to}px`, overflow: 'clip', boxSizing: 'border-box' },
      ],
      { duration, easing: style.getPropertyValue('--motion-glide-ease').trim(), fill: 'both' },
    );
    animRef.current = animation;
    animation.onfinish = () => {
      if (animRef.current === animation) animRef.current = null;
      animation.cancel();
    };
  }, [open, metadataOpen]);

  useEffect(() => () => animRef.current?.cancel(), []);

  return { cardRef, contentRef, headerRef, captureHeight };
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
  translationSource?: MailTranslationSource;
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
}: MailThreadCardProps) {
  const metadataId = useId();
  const disclosureRef = useRef<HTMLButtonElement | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [open, setOpen] = useState(openInitially);
  const { cardRef, contentRef, headerRef, captureHeight } = useCardDisclosureMotion(open, metadataOpen);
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
        captureHeight();
        setOpen(nextOpen);
        if (nextOpen) onOpened(message);
        else setMetadataOpen(false);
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
            {(translationSource || message.translationZh) && (
              <MailTranslateButton
                key={JSON.stringify([translationSource?.scope, message.id])}
                message={message}
                readText={translationSource ? (signal) => translationSource.readText(message, signal) : undefined}
              />
            )}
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
  translationSource?: MailTranslationSource;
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
}: MailThreadReaderProps) {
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
      translationSource={translationSource}
      onAction={onAction}
      onOpened={(opened) => onOpened?.(opened)}
    />
  );
  return (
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
  );
}
