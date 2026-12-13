import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useId, useRef, useState } from 'react';
import { ChevronRight, Copy, Forward, Mail, Reply, SquareCheckBig } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { ListGlide } from '@/components/common/ListGlide';
import { ContactIdentityMenu } from '@/components/common/ContactIdentityMenu';
import { useListGlide } from '@/hooks/useListGlide';
import {
  MailDate,
  MailFiles,
  MailOpenTrackingButton,
  MailTrackingBadge,
  MailTranslateButton,
} from './MailMessageMeta';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { MailMessageBody, ProviderMailBody } from './MailMessageBody';
import { splitThreadCards } from './mail-threads';

const replyActions = [
  { action: 'reply', label: '回复', shortcut: 'R', Icon: Reply },
  { action: 'forward', label: '转发', shortcut: 'F', Icon: Forward },
];

function MailThreadCard({ message, openInitially, address, onOpened, onAction, readOnly }) {
  const metadataId = useId();
  const disclosureRef = useRef(null);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const isOwn = message.direction === 'outgoing';
  const display = isOwn ? '我' : message.from;
  const to = message.to || address;
  const toMe =
    !isOwn && to.split(',').some((entry) => entry.trim().toLowerCase() === address.toLowerCase());
  const target = toMe ? '我' : message.toName || to;
  const senderAddress = message.fromEmail || (isOwn ? address : '');
  const initials = display
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join('');
  const contactActions = [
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

  function onMessageKey(event) {
    if (
      readOnly ||
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.target.closest(
        'input, textarea, select, [contenteditable], [role="dialog"], [role="menu"]',
      )
    )
      return;
    const item = replyActions.find(({ shortcut }) => shortcut.toLowerCase() === event.key);
    if (!item) return;
    event.preventDefault();
    onAction(item.action, message);
  }

  function onHeaderClick(event) {
    if (
      event.defaultPrevented ||
      !(event.target instanceof Element) ||
      !event.currentTarget.contains(event.target) ||
      event.target.closest('button, a, [role="button"]') ||
      disclosureRef.current?.getAttribute('aria-expanded') !== 'true'
    )
      return;
    disclosureRef.current.click();
  }

  return (
    <Collapsible
      className="mx-thread-card"
      defaultOpen={openInitially}
      onOpenChange={(open) => {
        if (open) onOpened(message);
        else setMetadataOpen(false);
      }}
      onKeyDown={onMessageKey}
    >
      <div className="mx-thread-header" data-glide-row={message.id} onClick={onHeaderClick}>
        <div className="mx-thread-heading">
          <CollapsibleTrigger
            ref={disclosureRef}
            className="mx-thread-trigger"
            aria-label={`${display}：${message.name}`}
          >
            <span className="mx-thread-sender">
              {isOwn ? (
                <Avatar size="sm" aria-hidden="true">
                  <AvatarFallback>{initials}</AvatarFallback>
                </Avatar>
              ) : (
                <span className="size-6 shrink-0" aria-hidden="true" />
              )}
              <strong>{display}</strong>
              <span className="mx-thread-direction">发给 {target}</span>
            </span>
            <span className="mx-thread-snippet">{message.body}</span>
            <span className="mx-thread-date mx-thread-date-collapsed">
              <MailDate message={message} listBucket="older" />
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
          <ContactIdentityMenu
            name={display}
            email={senderAddress}
            initials={initials}
            actions={readOnly ? [] : contactActions}
            triggerClassName="mx-thread-contact-trigger"
          />
        )}
        <div className="mx-thread-header-meta">
          {!readOnly && <MailTranslateButton message={message} />}
          {replyActions.map(({ action, label, shortcut, Icon }) => (
            <ActionTooltip
              key={action}
              label={label}
              shortcut={readOnly ? undefined : shortcut}
              disabled={readOnly}
              side="bottom"
              trigger={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="mx-detail-action mx-thread-action mx-privacy-trigger"
                  aria-label={`${label}：${message.name}`}
                  aria-keyshortcuts={readOnly ? undefined : shortcut}
                  disabled={readOnly}
                  onClick={() => onAction(action, message)}
                >
                  <Icon className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          ))}
          {!readOnly && <MailOpenTrackingButton message={message} />}
          <span className="mx-thread-date mx-thread-date-expanded">
            <MailDate message={message} listBucket="older" />
          </span>
        </div>
      </div>
      <AnimatedCollapsibleContent>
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
              {message.cc && (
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
          {readOnly ? (
            <ProviderMailBody body={message.html || message.body} truncated={message.truncated} />
          ) : (
            <MailMessageBody message={message} />
          )}
          <MailFiles
            files={message.files}
            localAttachments={message.localAttachments}
            readOnly={readOnly}
          />
        </div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}

export function MailThreadReader({
  messages,
  focusId,
  address,
  onOpened,
  onAction,
  readOnly = false,
}) {
  const glide = useListGlide(focusId, {
    isRowEligible: (row) => !row.closest('.mx-thread-card[data-open]'),
  });
  const [openedIds] = useState(() => new Set(messages.map(({ id }) => id)));
  const { first, middle, last } = splitThreadCards(messages, openedIds);
  // A historical entry link should reveal its target; the regular latest
  // message entry starts with every visible message in preview mode.
  const historicalFocus = focusId !== messages.at(-1)?.id ? focusId : null;
  const renderCard = (message) => (
    <MailThreadCard
      key={message.id}
      message={message}
      openInitially={message.id === historicalFocus}
      address={address}
      readOnly={readOnly}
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
