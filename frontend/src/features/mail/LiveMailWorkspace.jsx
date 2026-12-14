import { ariaShortcut, mailNavigationBindings } from '@/lib/shortcuts/bindings';
import { useMailNavigationKeys } from './useMailNavigationKeys';
import { useLiveMailTotal, useLiveUnreadCount } from './useLiveMailCount';
import { useMailSendQueue, useMailSyncStatus, useWatchMailSyncAccounts } from './MailSyncProvider';
import { lastSyncTimestamp } from './mail-sync-status';
import { MailSyncStatus } from './MailSyncStatus';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSplit, WorkspaceSplitMain, WorkspaceSplitSidebar } from '@/components/common/WorkspaceSplit';
import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { toast } from 'sonner';
import {
  archiveNylasThread,
  canUseLocalNylasEndpoint,
  readNylasMailAccounts,
  readNylasInbox,
  readNylasThread,
  readNylasThreadRoute,
  readNylasMessage,
  readNylasInlineImage,
  readNylasAttachment,
  readNylasRawMessage,
  sendNylasMessage,
  spamNylasThread,
  trashNylasThread,
  updateNylasUnread,
} from '@/services/integrations/nylas';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import { isMailThreadId, workspaceSettingsPath } from '@/config/page-paths';
import { defaultMailFolder, enterMailThread, mailFolderRoutes, mailLocation, openMailWindow,
  readMailFolderFromUrl, readMailThreadRoute, writeMailFolderToUrl } from './mail-location';
import { defaultMailView } from '@/config/mail-views';
import { MailSidebar } from './MailSidebar';
import { MailThreadReader } from './MailThreadReader';
import { useMailSource } from './use-mail-source';
import { resolveMailBlockSender } from './mail-block-sender';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { MailReaderDocument } from './MailReaderDocument';
import { MailFiles } from './MailMessageMeta';
import { downloadAttachmentBlob } from '@/lib/local-attachment-store';
import { LiveMailComposer } from './LiveMailComposer';
import { MailListRow } from './MailListRow';
import { dateGroup, dayKey, mailClock } from './mail-time';
import { useLiveMailPage } from './useLiveMailPage';
import { useLiveContactPictures } from './useLiveContactPictures';
import { useLiveMailboxPictures } from './useLiveMailboxPictures';
import './mail-workspace.css';

const liveViews = new Map(
  mailFolderRoutes.filter(([, view]) => view).map(([name, view]) => [name, view]),
);
const dateFields = (timestamp) => {
  if (!timestamp) return {};
  const instant = new Date(timestamp * 1000);
  return { date: dayKey(instant), clock: mailClock(instant) };
};
const subject = (item) => item.subject || '（无主题）';
const display = ({ name, email }) => name || email;
const addressList = (items) =>
  items.map(({ name, email }) => (name && email ? `${name} <${email}>` : name || email)).join('，');

function MailState({ title, description, action }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

function MailLoading({ fillList = false }) {
  const container = useRef(null);
  const [rowCount, setRowCount] = useState(1);
  useLayoutEffect(() => {
    if (!fillList) return;
    const panel = container.current;
    const row = panel.firstElementChild;
    const measure = () => {
      const height = row.getBoundingClientRect().height;
      const gap = Number.parseFloat(getComputedStyle(panel).rowGap) || 0;
      if (height) setRowCount(Math.max(1, Math.floor((panel.clientHeight + gap) / (height + gap))));
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(panel);
    resize.observe(row);
    return () => resize.disconnect();
  }, [fillList]);
  const rows = (
    <div ref={container} className={fillList ? 'mx-list-loading-rows' : 'grid gap-2'} aria-hidden="true">
      {Array.from({ length: fillList ? rowCount : 4 }, (_, index) => (
        <Skeleton
          key={index}
          className={`${fillList ? 'mx-list-loading-row' : 'h-9'} w-full motion-reduce:animate-none`}
        />
      ))}
    </div>
  );
  return (
    <div
      aria-busy="true"
      aria-label={fillList ? '正在读取邮件列表' : '正在读取邮件'}
      className={fillList ? 'mx-list-loading' : undefined}
    >
      {fillList && (
        <div className="mx-list-loading-heading" aria-hidden="true">
          <Skeleton className="w-12 motion-reduce:animate-none" />
        </div>
      )}
      {rows}
    </div>
  );
}

function MailReadError({ error, retry }) {
  const [wait, setWait] = useState(false);
  useEffect(() => {
    if (!error.retryAfter) {
      setWait(false);
      return;
    }
    setWait(true);
    const timer = setTimeout(() => setWait(false), error.retryAfter * 1000);
    return () => clearTimeout(timer);
  }, [error]);
  return (
    <Alert variant="warning" className="mb-3">
      <AlertTitle>未能读取邮件</AlertTitle>
      <AlertDescription>
        <p>{error.message}</p>
        <Button type="button" size="sm" variant="outline" disabled={wait} onClick={retry}>
          重试
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function LiveProviderBody({ account, thread, message, remoteImages, blockTrackers }) {
  const [detail, setDetail] = useState(null);
  const [retry, setRetry] = useState(0);
  const [inline, setInline] = useState({});
  const html = detail?.loaded?.body ?? message.html ?? '';
  const cidContents = JSON.stringify((detail?.loaded?.inlineIds ?? message.inlineIds ?? [])
    .filter((id) => html.includes('cid:' + id) || html.includes('cid:<' + id + '>')).slice(0, 6));
  useEffect(() => {
    const cids = JSON.parse(cidContents);
    if (!cids.length) return;
    const controller = new AbortController();
    // Limit parallelism for provider attachment reads. These images originate
    // from this mailbox and do not use the remote-image preference.
    void (async () => {
      for (const cid of cids) {
        if (controller.signal.aborted) return;
        try {
          const { url } = await readNylasInlineImage(account, thread, message.id, cid, controller.signal);
          if (!controller.signal.aborted) setInline((current) => ({ ...current, [cid]: url }));
        } catch { /* keep the rest of the message readable */ }
      }
    })();
    return () => controller.abort();
  }, [account, thread, message.id, cidContents]);
  useEffect(() => {
    if (!message.bodyMissing) return;
    const controller = new AbortController();
    readNylasMessage(account, thread, message.id, controller.signal).then(
      ({ message: loaded }) => { if (!controller.signal.aborted) setDetail({ loaded }); },
      (error) => { if (!controller.signal.aborted) setDetail({ error }); },
    );
    return () => controller.abort();
  }, [account, thread, message.id, message.bodyMissing, retry]);
  if (message.bodyMissing && !detail) return null;
  if (detail?.error) return <MailReadError error={detail.error} retry={() => { setDetail(null); setRetry((n) => n + 1); }} />;
  return <>
    <MailReaderDocument body={html} inlineImages={inline}
      snippet={detail?.loaded?.snippet || message.body}
      truncated={detail?.loaded?.truncated ?? message.truncated} remoteImages={remoteImages} blockTrackers={blockTrackers} />
    <MailFiles readOnly
      files={detail?.loaded?.files ?? message.files}
      providerAttachments={detail?.loaded?.attachments ?? message.attachments}
      onDownload={async ({ id, filename }, signal) => {
        const bytes = await readNylasAttachment(account, thread, message.id, id, signal);
        if (!signal.aborted) downloadAttachmentBlob(bytes, filename || '附件');
      }} />
  </>;
}

async function readLatestMailSource(account, threadId, signal) {
  const page = await readNylasThread(account, threadId, null, signal);
  // First-page archive and provider listings are newest-first. Fetch exactly one RFC message.
  const selected = page.messages.reduce((newest, candidate) =>
    !newest || (candidate.timestamp ?? 0) > (newest.timestamp ?? 0) ? candidate : newest, null);
  if (!selected?.id) throw new Error('没有可读取原文的邮件。');
  return readNylasRawMessage(account, threadId, selected.id, signal);
}

function LiveThread({
  account,
  address,
  aliases,
  thread,
  folder,
  onContactChange,
  canWrite,
  setUnread,
  onTrash,
  onCompose,
  sentVersion,
  remoteImages,
  blockTrackers,
  showTracking,
  onPopout,
  blockedSenders = [],
  onBlockSender,
  onUnblockSender,
}) {
  const mailSource = useMailSource();
  const fetchPage = useCallback(
    (cursor, signal) => readNylasThread(account, thread.id, cursor, signal),
    [account, thread.id],
  );
  const page = useLiveMailPage(fetchPage, 'messages');
  const { status: syncStatus } = useMailSyncStatus(account);
  const syncedAt = syncStatus ? lastSyncTimestamp(syncStatus) : null;
  const previousSync = useRef(null);
  useEffect(() => {
    if (!syncedAt) return;
    const seen = previousSync.current;
    previousSync.current = syncedAt;
    if (seen && seen !== syncedAt) void page.refresh();
  }, [syncedAt, page.refresh]);
  useEffect(() => {
    if (!page.refreshing) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void page.refresh();
    }, 1800);
    return () => clearInterval(timer);
  }, [page.refreshing, page.refresh]);

  const messages = useMemo(
    () => [...page.entries].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)),
    [page.entries],
  );
  const latest = messages.at(-1);
  const contactPictures = useLiveContactPictures(account, messages);
  const [composeError, setComposeError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const prepare = useRef(null);
  useEffect(() => () => prepare.current?.abort(), []);
  useEffect(() => {
    if (sentVersion) void page.refresh();
  }, [sentVersion, page.refresh]);
  async function respond(action, message = latest) {
    if (!canWrite || !message || prepare.current || !['reply', 'forward'].includes(action)) return;
    const controller = new AbortController();
    prepare.current = controller;
    setPreparing(true);
    setComposeError('');
    try {
      const { message: original } = await readNylasMessage(account, thread.id, message.id, controller.signal);
      if (controller.signal.aborted) return;
      if (action === 'forward' && (original.truncated || original.bodyMissing)) {
        setComposeError('这封邮件的完整正文无法读取，暂不能转发。');
        return;
      }
      onCompose({ kind: action, thread: thread.id, original });
    } catch (error) {
      if (!controller.signal.aborted) setComposeError(error.message);
    } finally {
      if (!controller.signal.aborted) setPreparing(false);
      prepare.current = null;
    }
  }
  useEffect(() => {
    const isSelf = latest?.from.some(({ email }) => email.toLowerCase() === address.toLowerCase());
    const person = (isSelf ? latest?.to : latest?.from)?.[0];
    if (!person) return;
    onContactChange?.({
      id: thread.id,
      from: display(person),
      email: person.email,
      name: subject(thread),
      live: true,
    });
    return () => onContactChange?.(null);
  }, [address, latest, onContactChange, thread]);
  return (
    <article className="mx-letter mx-thread-letter workspace-content-width" data-content-width="reading">
      <MailDetailActions readOnly message={{ ...thread, star: thread.starred, folder }}
        allowedActions={[
          ...(isMailThreadId(thread.id) ? ['popout'] : []),
          ...(canWrite ? ['unread', 'trash', ...(!preparing && latest ? ['reply', 'forward'] : [])] : []),
        ]}
        onAction={(action) => {
          if (action === 'popout') onPopout(thread.id);
          else if (action === 'unread') setUnread(thread);
          else if (action === 'trash') void onTrash?.(thread);
          else void respond(action);
        }} />
      <MailThreadHeader
        title={subject(thread)}
        message={{ ...thread, star: thread.starred, folder }}
        messages={messages}
        ownAddress={address}
        contactPictures={contactPictures}
        readOnly
        allowedActions={[
          ...(isMailThreadId(thread.id) ? ['popout'] : []),
          ...(canWrite ? ['unread', 'trash'] : []),
        ]}
        onAction={(action) => {
          if (action === 'popout') onPopout(thread.id);
          else if (action === 'unread') setUnread(thread);
          else if (action === 'trash') void onTrash?.(thread);
        }}
        blockedSenders={blockedSenders}
        loadBlockSender={onBlockSender ? (signal) =>
          readMailBlockSender(account, thread.id, address, aliases, signal) : undefined}
        canMoveBlockedThread={canWrite}
        onBlockSender={onBlockSender ? (payload) => onBlockSender(thread, payload) : undefined}
        onUnblockSender={onUnblockSender}
        mailSource={mailSource}
        readSource={(signal) => readLatestMailSource(account, thread.id, signal)}
      />
      {composeError && <p role="alert">{composeError}</p>}
      {page.error && <MailReadError error={page.error} retry={() => page.load(page.cursor)} />}
      {page.pending && !messages.length && <MailLoading />}
      {!page.pending && !page.error && !messages.length && <MailState title="没有可显示的邮件" />}
      {page.cursor && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page.pending}
          onClick={() => page.load(page.cursor)}
        >
          加载更多对话邮件
        </Button>
      )}
      {messages.length > 0 && (
        <MailThreadReader
          readOnly
          canRespond={canWrite && !preparing}
          onAction={respond}
          onViewSource={(message) => void mailSource.open((signal) => readNylasRawMessage(account, thread.id, message.id, signal), message.name)}
          showTracking={showTracking}
          renderBody={(message) => <LiveProviderBody account={account} thread={thread.id} message={message} remoteImages={remoteImages} blockTrackers={blockTrackers} />}
          address={address}
          focusId={messages.at(-1).id}
          messages={messages.map((message) => ({
            ...dateFields(message.timestamp),
            id: message.id,
            name: subject(message),
            from: message.from.map(display).join('、') || '未知发件人',
            fromEmail: message.from[0]?.email,
            avatarUrl: contactPictures[message.from[0]?.email?.toLowerCase()],
            to: message.to
              .map(({ email }) => email)
              .filter(Boolean)
              .join(', '),
            toName: addressList(message.to),
            cc: addressList(message.cc),
            direction:
              address &&
              message.from.some(({ email }) => email.toLowerCase() === address.toLowerCase())
                ? 'outgoing'
                : 'incoming',
            body: message.snippet,
            html: message.body,
            tracking: message.tracking,
            bodyMissing: message.bodyMissing,
            inlineIds: message.inlineIds,
            truncated: message.truncated,
            files: message.files,
            attachments: message.attachments,
          }))}
        />
      )}
    </article>
  );
}

async function readMailBlockSender(account, threadId, address, aliases, signal) {
  // Both menus read the same newest page on demand. The lightweight inbox
  // projection only has participants and cannot identify an exact From.
  const { messages } = await readNylasThread(account, threadId, null, signal);
  return resolveMailBlockSender(messages, address, aliases);
}

function LiveInbox({
  account,
  address,
  aliases,
  folder,
  query,
  opened,
  patchOpened,
  openThread,
  closeThread,
  onContactChange,
  refreshUnread,
  canWrite,
  onCompose,
  sentVersion,
  sentNotice,
  remoteImages,
  blockTrackers,
  showTracking,
  showUnreadDot,
  archivedThreadId,
  blockedSenders = [],
  onUpdateBlockedSenders,
}) {
  const [notice, setNotice] = useState('');
  const [mutationError, setMutationError] = useState('');
  const updating = useRef(new Set());
  const canBlockSender = typeof onUpdateBlockedSenders === 'function';
  const { status: syncStatus } = useMailSyncStatus(account);
  const syncMarker = syncStatus
    ? `${lastSyncTimestamp(syncStatus) ?? ''}:${syncStatus.syncedCount ?? ''}:${syncStatus.state}`
    : '';
  const lastSyncMarker = useRef('');
  const navigation = useMailNavigationKeys(opened?.id, closeThread);
  const view = liveViews.get(folder) ?? 'inbox';
  const fetchPage = useCallback(
    (cursor, signal) => readNylasInbox(account, cursor, signal, view),
    [account, view],
  );
  const page = useLiveMailPage(fetchPage, 'threads');
  useEffect(() => {
    if (!syncMarker) return;
    if (!lastSyncMarker.current) {
      lastSyncMarker.current = syncMarker;
      return;
    }
    if (lastSyncMarker.current === syncMarker || page.pending) return;
    lastSyncMarker.current = syncMarker;
    if (syncStatus?.state === 'complete') {
      void page.refresh();
      if (view === 'inbox' || view === 'unread') refreshUnread();
    }
  }, [syncMarker, syncStatus?.state, view, page.pending, page.refresh, refreshUnread]);
  useEffect(() => {
    if (sentVersion) void page.refresh();
  }, [sentVersion, page.refresh]);
  useEffect(() => {
    if (archivedThreadId) {
      page.updateEntry(archivedThreadId, () => null);
    }
  }, [archivedThreadId]);

  async function moveThread(thread, kind) {
    if (!canWrite || updating.current.has(thread.id)) return false;
    updating.current.add(thread.id);
    setMutationError('');
    try {
      if (kind === 'trash' || kind === 'restore') {
        await trashNylasThread(account, thread.id, kind === 'restore');
      } else {
        await spamNylasThread(account, thread.id);
      }
      page.updateEntry(thread.id, () => null);
      if (opened?.id === thread.id) closeThread();
      refreshUnread();
      return true;
    } catch (error) {
      setMutationError(error.message);
      return false;
    } finally {
      updating.current.delete(thread.id);
    }
  }

  async function handleBlockSender(thread, { sender, moveToSpam }) {
    if (!sender?.email || !onUpdateBlockedSenders) return;
    const normalizedEmail = sender.email.trim().toLowerCase();
    const existing = blockedSenders.filter((item) => item.email?.toLowerCase() !== normalizedEmail);
    const next = [
      { email: normalizedEmail, name: sender.name || normalizedEmail, blockedAt: new Date().toISOString() },
      ...existing,
    ];
    const saved = await onUpdateBlockedSenders(next);
    if (!saved) {
      toast.error('保存屏蔽列表失败，请重试');
      return;
    }
    if (moveToSpam && thread) {
      const moved = await moveThread(thread, 'spam');
      toast.success(moved ? '已屏蔽该发件人并将当前邮件移入垃圾邮件' : '已屏蔽该发件人');
    } else {
      toast.success('已屏蔽该发件人');
    }
  }

  async function handleUnblockSender(email) {
    if (!email || !onUpdateBlockedSenders) return;
    const normalizedEmail = email.trim().toLowerCase();
    const next = blockedSenders.filter((item) => item.email?.toLowerCase() !== normalizedEmail);
    const saved = await onUpdateBlockedSenders(next);
    if (saved) toast.success('已取消屏蔽');
    else toast.error('取消屏蔽失败，请重试');
  }
  async function setUnread(thread) {
    if (!canWrite || updating.current.has(thread.id)) return;
    updating.current.add(thread.id);
    setMutationError('');
    try {
      const { unread } = await updateNylasUnread(account, thread.id, !thread.unread);
      page.updateEntry(thread.id, (entry) => view === 'unread' && !unread ? null : { ...entry, unread });
      patchOpened((current) => current?.id === thread.id ? { ...current, unread } : current);
      refreshUnread();
    } catch (error) {
      setMutationError(error.message);
    } finally {
      updating.current.delete(thread.id);
    }
  }
  const { hover, bindings, isHovered } = useListGlide(opened?.id ?? account, { trackWidth: true });
  const group = dateGroup();
  const term = query.trim().toLocaleLowerCase();
  const sorted = page.entries
    .filter(
      (item) =>
        !term ||
        [subject(item), item.snippet, addressList(item.participants)].some((value) =>
          value.toLocaleLowerCase().includes(term),
        ),
    )
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  const groups = Map.groupBy(sorted, (item) => group(dateFields(item.timestamp).date));
  return (
    <WorkspaceSplitMain className="mx-main" ref={navigation.detail} aria-label={opened ? '邮件详情' : folder}>
      <header className="mx-toolbar workspace-split-toolbar">
        <div className="mx-heading">
          {opened && (
            <WorkspaceAction
              type="button"
              className="mx-back"
              onClick={closeThread}
              aria-label="返回列表"
              aria-keyshortcuts={ariaShortcut(mailNavigationBindings.back)}
            >
              <ArrowLeft className="size-4.25" />
            </WorkspaceAction>
          )}
          <h1>{opened ? '邮件详情' : folder}</h1>
          {!opened && account && (
            <MailSyncStatus
              account={{ id: account, email: address }}
              align="start"
              busy={page.pending}
              onRefresh={() => {
                void (page.entries.length ? page.refresh({ manual: true }) : page.load());
                refreshUnread();
              }}
            />
          )}
        </div>
      </header>
      {(notice || sentNotice) && (
        <p role="status" className="mx-notice">
          {notice || '邮件已发送'}
        </p>
      )}
      {mutationError && <p role="alert" className="mx-notice">{mutationError}</p>}
      {opened ? (
        <div className="mx-scroll workspace-split-scroll">
          <LiveThread
            key={opened.id}
            account={account}
            address={address}
            aliases={aliases}
            thread={opened}
            folder={folder}
            canWrite={canWrite}
            setUnread={setUnread}
            onTrash={async (item) => {
              const restoring = folder === '废纸篓';
              const ok = await moveThread(item, restoring ? 'restore' : 'trash');
              if (ok) toast.success(restoring ? '已恢复到收件箱' : '已移至废纸篓');
            }}
            onCompose={onCompose}
            sentVersion={sentVersion}
            remoteImages={remoteImages}
            blockTrackers={blockTrackers}
            showTracking={showTracking}
            onPopout={(id) => {
              if (!openMailWindow(id)) setNotice('浏览器拦截了新窗口。');
            }}
            onContactChange={onContactChange}
            blockedSenders={blockedSenders}
            onBlockSender={canBlockSender ? handleBlockSender : undefined}
            onUnblockSender={canBlockSender ? handleUnblockSender : undefined}
          />
        </div>
      ) : (
        <div
          className="mx-scroll workspace-split-scroll glide-list mx-message-list workspace-pane-inset workspace-scroll-no-gutter"
          {...bindings}
          ref={navigation.list}
        >
          <ListGlide hover={hover} />
          {page.error && <MailReadError error={page.error} retry={() => page.load(page.cursor)} />}
          {page.pending && !page.error && !page.entries.length && <MailLoading fillList />}
          {!page.pending && !page.error && !sorted.length && (term || !page.cursor) && (
            <MailState title={term ? '当前已加载邮件没有匹配项' : '此视图没有邮件'} />
          )}
          {Array.from(groups, ([label, items]) => (
            <section className="mx-group" key={label} aria-label={label}>
              <h2>{label}</h2>
              {items.map((item) => {
                const date = dateFields(item.timestamp);
                const people = item.participants.map(display).join('、') || '—';
                return (
                  <MailListRow
                    key={item.id}
                    readOnly
                    canSetUnread={canWrite}
                    canCopyThreadLink={isMailThreadId(item.id)}
                    showTracking={showTracking}
                    message={{
                      ...item,
                      ...date,
                      name: subject(item),
                      from: people,
                      body: item.snippet,
                      star: item.starred,
                      folder,
                    }}
                    fromTitle={`对话参与者：${people}`}
                    unread={item.unread}
                    showUnreadDot={showUnreadDot}
                    count={item.count}
                    hasAttachments={item.hasAttachments}
                    hovered={isHovered(item.id)}
                    blockedSenders={blockedSenders}
                    loadBlockSender={canBlockSender ? (signal) =>
                      readMailBlockSender(account, item.id, address, aliases, signal) : undefined}
                    canMoveBlockedThread={canWrite}
                    onBlockSender={canBlockSender ? (payload) => handleBlockSender(item, payload) : undefined}
                    onUnblockSender={canBlockSender ? handleUnblockSender : undefined}
                    readSource={(signal) => readLatestMailSource(account, item.id, signal)}
                    onOpen={() => openThread(item)}
                    onAction={async (action) => {
                      if (action === 'open') openThread(item);
                      if (action === 'popout') {
                        if (!openMailWindow(item.id)) setNotice('浏览器拦截了新窗口。');
                      }
                      if (action === 'unread') await setUnread(item);
                      if (action === 'trash') {
                        const restoring = folder === '废纸篓';
                        const ok = await moveThread(item, restoring ? 'restore' : 'trash');
                        if (ok) toast.success(restoring ? '已恢复到收件箱' : '已移至废纸篓');
                      }
                      if (action === 'copySubject' || action === 'copyThreadLink' || action === 'copyId') {
                        try {
                          const text =
                            action === 'copyThreadLink'
                              ? new URL(mailLocation(item.id), location.origin).href
                              : action === 'copyId'
                                ? item.id
                                : subject(item);
                          await navigator.clipboard.writeText(text);
                          setNotice(
                            action === 'copyThreadLink'
                              ? '已复制线程链接。'
                              : action === 'copyId'
                                ? '已复制邮件 ID。'
                                : '已复制邮件主题。',
                          );
                        } catch {
                          setNotice('未能访问剪贴板。');
                        }
                      }
                    }}
                  />
                );
              })}
            </section>
          ))}
          {page.cursor && (
            <div className="flex justify-center p-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page.pending || Boolean(page.error)}
                onClick={() => page.load(page.cursor)}
              >
                {page.pending ? '正在加载…' : '加载更多'}
              </Button>
            </div>
          )}
        </div>
      )}
    </WorkspaceSplitMain>
  );
}

const fetchAccounts = (_cursor, signal) => readNylasMailAccounts(signal);

function LocalInbox({
  onContactChange,
  renderEmpty,
  view = defaultMailView,
  selectView,
  showUnreadCount,
  remoteImages,
  blockTrackers,
  showTracking,
  sendPreferences,
  blockedSenders = [],
  onUpdateBlockedSenders,
}) {
  const page = useLiveMailPage(fetchAccounts, 'accounts');
  useWatchMailSyncAccounts(page.pending || page.error ? null : page.entries);
  const [selectedId, setSelectedId] = useState(null);
  const [folder, setFolder] = useState(() => readMailFolderFromUrl({ onlyLive: true }));
  const [query, setQuery] = useState('');
  const routeId = useSyncExternalStore(subscribeToPath, readMailThreadRoute);
  const [openRecord, setOpened] = useState(null);
  const [routeFailure, setRouteFailure] = useState(null);
  const [routeAttempt, setRouteAttempt] = useState(0);
  const opened = routeId ? (openRecord?.id === routeId ? openRecord : null)
    : (!isMailThreadId(openRecord?.id) ? openRecord : null);
  const [composer, setComposer] = useState(null);
  const [sentVersion, setSentVersion] = useState(0);
  const [sentNotice, setSentNotice] = useState(false);
  const [archivedThreadId, setArchivedThreadId] = useState(null);
  const sendQueue = useMailSendQueue();
  const restoredDrafts = useSyncExternalStore(sendQueue.subscribe, sendQueue.snapshot);
  const previousView = useRef(view);
  const workflow = !routeId && view !== defaultMailView;
  useEffect(() => subscribeToPath(() => setFolder(readMailFolderFromUrl({ onlyLive: true }))), []);
  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    setOpened(null);
    if (readMailThreadRoute()) navigateTo(mailLocation(null), { replace: true });
    setQuery('');
  }, [view]);
  useEffect(() => {
    if (!routeId || opened?.id === routeId) return;
    const controller = new AbortController();
    setRouteFailure(null);
    readNylasThreadRoute(routeId, controller.signal).then(
      ({ thread, account }) => {
        if (controller.signal.aborted) return;
        setSelectedId(account);
        setOpened({ ...thread, account });
      },
      (error) => { if (!controller.signal.aborted) setRouteFailure({ id: routeId, error }); },
    );
    return () => controller.abort();
  }, [routeId, opened?.id, routeAttempt]);
  const mailboxPictures = useLiveMailboxPictures(page.entries);
  const accounts = page.entries.map(({
    id, email, canWrite, canTrack, senderName, signatureHtml, defaultNewSignature, defaultReplySignature, aliases,
  }, i) => ({
    id,
    avatarUrl: mailboxPictures[id],
    email: email || `已授权邮箱 ${i + 1}`,
    name: senderName || '',
    aliases,
    initial: (senderName || email)?.[0]?.toUpperCase() || '邮',
    canWrite: canWrite === true,
    canTrack: canTrack === true,
    signatureHtml,
    defaultNewSignature,
    defaultReplySignature,
  }));
  const defaultAccountId =
    sendPreferences?.defaultSendAccount && sendPreferences.defaultSendAccount !== 'primary'
      ? sendPreferences.defaultSendAccount
      : undefined;
  const account =
    accounts.find(({ id }) => id === (opened?.account || selectedId)) ??
    accounts.find(({ id }) => id === defaultAccountId) ??
    accounts[0];
  const unread = useLiveUnreadCount(showUnreadCount ? account?.id : undefined);
  const total = useLiveMailTotal(account?.id);
  const goSettings = () => navigateTo(workspaceSettingsPath('mail'));
  const closeThread = () => {
    setOpened(null);
    if (routeId) navigateTo(mailLocation(null), { replace: true });
  };
  const openThread = (thread) => {
    setOpened({ ...thread, account: account.id });
    if (isMailThreadId(thread.id)) enterMailThread(thread.id);
  };
  const finishSent = useCallback(
    ({ accountId, kind, thread }) => {
      setSentNotice(true);
      setSentVersion((version) => version + 1);
      total.refresh();
      unread.refresh();
      if (
        sendPreferences?.autoArchiveOnSend !== false &&
        kind === 'reply' &&
        thread &&
        folder === '收件箱'
      ) {
        void archiveNylasThread(accountId, thread)
          .then(() => {
            setArchivedThreadId(thread);
            setOpened((current) => (current?.id === thread ? null : current));
          })
          .catch(() => {});
      }
    },
    [folder, sendPreferences?.autoArchiveOnSend, total, unread],
  );
  const writableAccounts = accounts.filter(({ canWrite }) => canWrite);
  const preferredSender = writableAccounts.find(({ id }) => id === account?.id) ??
    writableAccounts.find(({ id }) => id === defaultAccountId) ?? writableAccounts[0];
  const composerAccount = composer
    ? accounts.find(({ id }) => id === composer.accountId) ?? account
    : null;
  useEffect(() => {
    if (composer || !account || !restoredDrafts.length) return;
    const restored = sendQueue.takeDraft();
    if (restored) setComposer(restored);
  }, [account, composer, restoredDrafts, sendQueue]);

  function scheduleSend({ accountId, payload, draft, composer: pendingComposer, seconds }) {
    const id = `mail-undo-send:${payload.requestKey}`;
    const previousDraft = { ...pendingComposer, accountId, draft };
    const undo = sendQueue.schedule({
      key: payload.requestKey,
      delay: seconds * 1000,
      draft: previousDraft,
      send: async () => {
        const result = await sendNylasMessage(accountId, payload);
        if (result.sent !== true) throw new Error('send_failed');
        return result;
      },
      onStart: () => toast.loading('正在发送…', { id, action: null }),
      onSuccess: () => {
        toast.success('已成功发送', { id, action: null });
        finishSent({ accountId, kind: pendingComposer.kind, thread: pendingComposer.thread });
      },
      onFailure: (_error, recover, discard) => toast.error('未能确认发送结果', {
        id,
        duration: Infinity,
        description: '请先查看「已发送」。继续处理会使用同一发送编号。',
        closeButton: false,
        dismissible: false,
        onDismiss: discard,
        action: {
          label: '继续处理',
          onClick: () => {
            recover({
              ...previousDraft,
              retryPayload: payload,
              sendError: '请先查看「已发送」；再次发送会使用同一发送编号。',
            });
            toast.dismiss(id);
          },
        },
      }),
      onFinish: () => toast.dismiss(id),
    });
    if (!undo) throw new Error('未能安排发送，请重试。');
    setComposer(null);
    toast('等待发送', {
      id,
      duration: Infinity,
      description: `${seconds} 秒内可撤销`,
      action: {
        label: '撤销',
        onClick: () => { if (undo()) toast.dismiss(id); },
      },
    });
  }
  if (!account) {
    if (page.pending)
      return (
        <WorkspaceSplit className="mx" sheetEdges={routeId ? 'start' : 'start end'}>
          <WorkspaceSplitSidebar className="mx-nav workspace-split-scroll" aria-label="正在读取邮件侧栏" aria-busy="true">
            <div className="grid gap-3">
              <Skeleton className="h-9 w-full motion-reduce:animate-none" aria-hidden="true" />
              <Skeleton className="h-8 w-full motion-reduce:animate-none" aria-hidden="true" />
              <Skeleton className="h-9 w-full motion-reduce:animate-none" aria-hidden="true" />
            </div>
          </WorkspaceSplitSidebar>
          <WorkspaceSplitMain className="mx-main" aria-label={routeId ? '邮件详情' : '邮件列表'}>
            {!routeId && (
              <header className="mx-toolbar workspace-split-toolbar" aria-hidden="true">
                <Skeleton className="h-4 w-12 motion-reduce:animate-none" />
              </header>
            )}
            <div className="mx-scroll workspace-split-scroll workspace-pane-inset">
              <MailLoading fillList={!routeId} />
            </div>
          </WorkspaceSplitMain>
        </WorkspaceSplit>
      );
    if (page.error)
      return (
        <div className="workspace-pane-inset">
          <MailReadError error={page.error} retry={() => page.load()} />
        </div>
      );
    return renderEmpty ? (
      renderEmpty('暂无已授权邮箱。')
    ) : (
      <MailState
        title="还没有连接邮箱"
        action={
          <Button type="button" variant="outline" onClick={goSettings}>
            前往邮箱连接
          </Button>
        }
      />
    );
  }
  return (
    <WorkspaceSplit className="mx" sheetEdges={opened ? 'start' : 'start end'}>
      <MailSidebar
        readOnly
        canCompose={Boolean(preferredSender)}
        onCompose={() => {
          if (!preferredSender) return;
          setSentNotice(false);
          setComposer({ kind: 'new', accountId: preferredSender.id });
        }}
        folder={workflow ? null : folder}
        query={query}
        searchLabel="搜索已加载邮件"
        onSearch={(value) => {
          setQuery(value);
          closeThread();
        }}
        accounts={accounts}
        selected={account}
        onAccountChange={(id) => {
          setSelectedId(id);
          setComposer(null);
          setSentNotice(false);
          closeThread();
          setQuery('');
          setFolder(defaultMailFolder);
          writeMailFolderToUrl(defaultMailFolder, { replace: true });
          selectView?.(defaultMailView);
        }}
        onFolderChange={(name) => {
          if (folder !== name) setQuery('');
          setFolder(name);
          writeMailFolderToUrl(name);
          closeThread();
          selectView?.(defaultMailView);
        }}
        onConnect={goSettings}
        status={account.canWrite ? undefined : '真实邮箱 · 只读'}
        unreadCount={unread.count}
        totalCount={total.count}
      />
      {routeId && !opened ? (
        <WorkspaceSplitMain className="mx-main" aria-label="邮件详情">
          <div className="mx-scroll workspace-split-scroll workspace-pane-inset">
            {routeFailure?.id === routeId ? (
              <>
                <MailReadError error={routeFailure.error} retry={() => setRouteAttempt((n) => n + 1)} />
                <Button type="button" variant="outline" onClick={closeThread}>返回邮件列表</Button>
              </>
            ) : <MailLoading />}
          </div>
        </WorkspaceSplitMain>
      ) : workflow ? (
        <WorkspaceSplitMain className="mx-main" aria-label={view}>
          <div className="mx-scroll workspace-split-scroll mx-message-list workspace-pane-inset">
            <MailState title={`暂无${view}邮件`} description="真实邮箱暂未接入此工作流。" />
          </div>
        </WorkspaceSplitMain>
      ) : (
        <LiveInbox
          key={account.id + ':' + folder}
          account={account.id}
          address={account.email}
          aliases={account.aliases}
          folder={folder}
          query={query}
          refreshUnread={unread.refresh}
          opened={opened}
          patchOpened={setOpened}
          openThread={openThread}
          closeThread={closeThread}
          onContactChange={onContactChange}
          canWrite={account.canWrite}
          onCompose={(next) => {
            setSentNotice(false);
            setComposer({ ...next, accountId: account.id });
          }}
          sentVersion={sentVersion}
          sentNotice={sentNotice}
          remoteImages={remoteImages}
          blockTrackers={blockTrackers}
          showTracking={showTracking}
          showUnreadDot={showUnreadCount}
          archivedThreadId={archivedThreadId}
          blockedSenders={blockedSenders}
          onUpdateBlockedSenders={onUpdateBlockedSenders}
        />
      )}
      {composer && composerAccount && (
        <LiveMailComposer
          account={composerAccount}
          accounts={accounts}
          composer={composer}
          trackingRequested={showTracking}
          replyMode={sendPreferences?.defaultReplyMode ?? 'reply'}
          undoSendSeconds={sendPreferences?.undoSendSeconds ?? 5}
          onClose={() => setComposer(null)}
          onScheduleSend={scheduleSend}
          onSent={(info) => {
            setComposer(null);
            finishSent(info ?? { accountId: composerAccount.id, kind: composer.kind, thread: composer.thread });
          }}
        />
      )}
    </WorkspaceSplit>
  );
}

export function LiveMailWorkspace({
  onContactChange,
  renderEmpty,
  view,
  selectView,
  showUnreadCount,
  remoteImages,
  blockTrackers,
  showTracking,
  sendPreferences,
  blockedSenders,
  onUpdateBlockedSenders,
}) {
  if (!canUseLocalNylasEndpoint()) {
    return (
      <MailState
        title="真实邮件仅供 Mac mini 本机访问"
        description="请在 Mac mini 的 localhost:4178 打开邮件。局域网预览不会读取真实邮件。"
      />
    );
  }
  return (
    <LocalInbox
      onContactChange={onContactChange}
      renderEmpty={renderEmpty}
      showUnreadCount={showUnreadCount}
      remoteImages={remoteImages}
      blockTrackers={blockTrackers}
      showTracking={showTracking}
      sendPreferences={sendPreferences}
      blockedSenders={blockedSenders}
      onUpdateBlockedSenders={onUpdateBlockedSenders}
      view={view}
      selectView={selectView}
    />
  );
}
