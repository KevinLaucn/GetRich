import { useMailNavigationKeys } from './useMailNavigationKeys';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { MailSidebar } from './MailSidebar';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import { enterMailThread, mailLocation, openMailWindow, readMailFolderFromUrl, readMailThreadRoute, writeMailFolderToUrl } from './mail-location';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceSplit, WorkspaceSplitMain } from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMessageListGlide } from '@/hooks/useListGlide';
import { ListGlide } from '@/components/common/ListGlide';
import { ArrowLeft, ArrowRight, Check, FileText, Clock } from 'lucide-react';
import { demoMailSignature, mailSeed } from './data/mail-fixtures.js';
import { exampleMailLabels } from './data/mail-labels.js';
import { defaultMailAccount, demoMailAccounts, inboxMailAccounts } from './data/mail-accounts.js';
import { mailAccountUnreadEnabled } from '@/services/notification-preferences';
import { MailDate } from './MailMessageMeta';
import { MailThreadReader } from './MailThreadReader';
import { MailComposeForm } from './MailComposeForm';
import { MailAccountMenu } from './MailAccountMenu';
import {
  hasMailAddress,
  mailRecipientDirectory,
  replyRecipientNames,
  replyRecipients,
} from './mail-recipients';
import { removeLocalAttachments, storeLocalAttachments } from './mail-local-attachments';
import { dueLocalMail, scheduledFolder } from './mail-schedule';
import { demoThreadRouteId, groupMailRows, indexMailThreads, readMailThread } from './mail-threads';
import { defaultMailView } from '@/config/mail-views';
import {
  isMailWorkflowView,
  matchesMailWorkflow,
  toggleMailWorkflowLabel,
  withMailWorkflowLabels,
} from './mail-workflow';
import { dateGroup, dateOf, dayKey, mailClock, mailTimestamp } from './mail-time';
import { MailDetailActions, MailThreadHeader } from './MailDetailActions';
import { resolveMailBlockSender } from './mail-block-sender';
import { MailListRow } from './MailListRow';
import { MailBulkToolbar } from './MailBulkToolbar';
import {
  ariaShortcut,
  mailListBindings,
  mailNavigationBindings,
} from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import { applyMailBatch, mailActionFields } from './mail-action-state';
import './mail-workspace.css';

const address = defaultMailAccount.email;
const mailAccount = (id) => demoMailAccounts.find((account) => account.id === id);
const demoBlockSender = (messages, ownAddress) =>
  resolveMailBlockSender(
    messages.map((message) => ({
      from: [{ email: message.fromEmail, name: message.from }],
      timestamp: Date.parse(mailTimestamp(message).dateTime ?? ''),
      draft: message.direction === 'outgoing' || ['草稿', scheduledFolder].includes(message.folder),
    })),
    ownAddress,
  );
const draftSender = (draft) =>
  mailAccount(draft?.senderAccountId) ?? mailAccount(draft?.accountId) ?? defaultMailAccount;
const key = 'fcj-mail';
const deepLink = 'mail';
const inAllMail = (mail) => !['草稿', '垃圾邮件', '废纸篓', scheduledFolder].includes(mail.folder);
const scheduleDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
function localMailTime(date) {
  return { date: dayKey(date), clock: mailClock(date) };
}
async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  // The private LAN preview uses HTTP, where navigator.clipboard may be unavailable.
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.className = 'sr-only';
  document.body.append(field);
  const previous = document.activeElement;
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previous?.focus({ preventScroll: true });
  }
}
function loadExample() {
  const seed = mailSeed();
  try {
    const cached = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(cached)) {
      const byId = new Map(cached.map((x) => [x.id, x]));
      const ids = new Set(seed.map((x) => x.id));
      return [
        ...cached.filter((x) => !ids.has(x.id)),
        ...seed.map((x) => {
          const old = byId.get(x.id);
          if (!old) return x;
          const editedDraft = x.folder === '草稿' && old.time === '刚刚';
          return {
            ...x,
            folder: old.folder ?? x.folder,
            unread: old.unread ?? x.unread,
            star: old.star ?? x.star,
            labels: old.labels ?? x.labels,
            previousFolder: old.previousFolder,
            muted: old.muted,
            snoozeUntil: old.snoozeUntil,
            taskAdded: old.taskAdded,
            ...(editedDraft
              ? {
                  to: old.to,
                  cc: old.cc,
                  bcc: old.bcc,
                  kind: old.kind,
                  signature: old.signature,
                  recipientNames: old.recipientNames,
                  localAttachments: old.localAttachments,
                  scheduleAt: old.scheduleAt,
                  localDelivery: old.localDelivery,
                  fromEmail: old.fromEmail,
                  fromName: old.fromName,
                  accountId: old.accountId,
                  senderAccountId: old.senderAccountId,
                  threadId: old.threadId,
                  name: old.name,
                  body: old.body,
                  editorState: old.editorState,
                  quotedText: old.quotedText,
                  date: old.date,
                  time: old.time,
                  clock: old.clock,
                  files: old.files,
                }
              : {}),
          };
        }),
      ];
    }
  } catch {}
  return seed;
}
const matches = (q, ...v) => v.join(' ').toLowerCase().includes(q.trim().toLowerCase());
const loadEmpty = () => [];
export function MailWorkspace({
  view,
  selectView,
  Modal,
  onContactChange,
  showUnreadCount = true,
  notificationProfile = {},
  example = true,
  sourceNotice,
  onConnectAccount,
}) {
  const load = example ? loadExample : loadEmpty;
  const [items, setItems] = useState(load),
    [folder, setFolder] = useState(() => readMailFolderFromUrl()),
    [q, setQ] = useState('');
  const [active, setActive] = useState(null),
    [draft, setDraft] = useState(null),
    [status, setStatus] = useState('');
  const [threadRouteId, setThreadRouteId] = useState(readMailThreadRoute);
  const [blockedSenders, setBlockedSenders] = useState([]);
  useEffect(() => {
    const sync = () => {
      setFolder(readMailFolderFromUrl());
      setThreadRouteId(readMailThreadRoute());
      setActive(new URLSearchParams(location.search).get(deepLink));
    };
    sync();
    return subscribeToPath(sync);
  }, []);
  const [now, setNow] = useState(Date.now);
  const [picked, setPicked] = useState(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const workspace = useRef(null);
  const deliveryLock = useRef(false);
  const previousView = useRef(view);
  const attachments = view === '附件';
  const workflowView = isMailWorkflowView(view);
  const listTitle = attachments ? '附件' : workflowView ? view : folder;
  const [connect, setConnect] = useState(false);
  const [accountEmail, setAccountEmail] = useState('');
  const { hover, bindings, isHovered } = useMessageListGlide(
    JSON.stringify([view, folder, q, active]),
  );
  useEffect(() => {
    if (view !== previousView.current) {
      previousView.current = view;
      closeDetail();
      setQ('');
      clearSelection();
    }
  }, [view]);
  useEffect(() => {
    if (!example) return;
    function sync(event) {
      if (event.type === 'focus' || event.key === key || event.key === null) setItems(load());
      setNow(Date.now());
    }
    window.addEventListener('storage', sync);
    window.addEventListener('focus', sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', sync);
    };
  }, [example]);
  useEffect(() => {
    const next = Math.min(...items.map((x) => x.snoozeUntil).filter((until) => until > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [items, now]);
  useEffect(() => {
    const current = Date.now();
    if (
      items.some((x) => x.folder === scheduledFolder && x.scheduleAt <= current && x.scheduleAt > 0)
    ) {
      const rows = load();
      const next = dueLocalMail(rows, current, localMailTime(new Date(current)));
      if (next !== rows) commit(next, { requirePersistence: true });
      else setItems(rows);
      return;
    }
    const next = Math.min(
      ...items
        .filter((x) => x.folder === scheduledFolder)
        .map((x) => x.scheduleAt)
        .filter((at) => at > current),
    );
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2147483647, next - current));
    return () => clearTimeout(timer);
  }, [items, now]);
  const recipientDirectory = useMemo(() => mailRecipientDirectory(items, address), [items]);
  const activeMessage = items.find((x) => x.id === active);
  const read = useMemo(() => {
    if (!threadRouteId) return activeMessage;
    if (activeMessage && demoThreadRouteId(activeMessage) === threadRouteId) return activeMessage;
    return items.filter((item) => demoThreadRouteId(item) === threadRouteId)
      .sort((a, b) => Number(b.folder === folder) - Number(a.folder === folder) || (mailTimestamp(b) ?? 0) - (mailTimestamp(a) ?? 0))[0];
  }, [threadRouteId, activeMessage, items, folder]);
  const navigation = useMailNavigationKeys(threadRouteId ?? active, closeDetail);
  const threads = indexMailThreads(items);
  const thread = read ? readMailThread(threads, read) : [];
  useEffect(() => {
    onContactChange?.(read ?? null);
  }, [read, onContactChange]);
  const isSnoozed = (x) => x.snoozeUntil > now;
  const inInbox = (x) => x.folder === '收件箱' && !isSnoozed(x);
  const count = showUnreadCount
    ? items.filter(
        (x) =>
          inInbox(x) &&
          x.unread &&
          mailAccountUnreadEnabled(notificationProfile, x.accountId ?? defaultMailAccount.id),
      ).length
    : 0;
  const labels = example ? exampleMailLabels() : [];
  function commit(rows, { requirePersistence = false } = {}) {
    if (!example) return false;
    try {
      localStorage.setItem(key, JSON.stringify(rows));
    } catch {
      if (requirePersistence) return false;
    }
    setItems(rows);
    return true;
  }
  function patch(id, fields) {
    commit(load().map((x) => (x.id === id ? { ...x, ...fields } : x)));
  }
  function closeDetail() {
    navigateTo(mailLocation(null), { replace: true });
    setActive(null);
  }
  function changeFolder(name) {
    setFolder(name);
    closeDetail();
    writeMailFolderToUrl(name);
    setQ('');
    setStatus('');
    clearSelection();
    selectView(defaultMailView);
  }
  function open(x) {
    clearSelection();
    enterMailThread(demoThreadRouteId(x));
    setActive(x.id);
    setStatus('');
    if (x.unread) patch(x.id, { unread: false });
  }
  function runAction(action, x = read, value) {
    if (!x) return;
    const id = x.id;
    switch (action) {
      case 'archive': {
        const restore = x.folder === '已归档';
        const fields = mailActionFields(x, restore ? 'restoreArchive' : 'archive');
        if (!fields) return;
        patch(id, fields);
        closeDetail();
        setStatus(restore ? '已恢复到收件箱。' : '已在本地归档。');
        break;
      }
      case 'trash': {
        const restore = x.folder === '废纸篓';
        patch(id, mailActionFields(x, restore ? 'restoreTrash' : 'trash'));
        closeDetail();
        setStatus(restore ? '已从废纸篓恢复。' : '已移到废纸篓，可恢复。');
        break;
      }
      case 'mute':
        patch(id, { muted: !x.muted, ...(inInbox(x) && !x.muted ? { folder: '已归档' } : {}) });
        if (!x.muted && inInbox(x)) closeDetail();
        setStatus(x.muted ? '已取消本地静音。' : '已标记本地静音。演示邮箱没有实时同步。');
        break;
      case 'reply': {
        const sender = mailAccount(x.accountId) ?? defaultMailAccount;
        setDraft({
          ...replyRecipients(x, sender.email),
          recipientNames: replyRecipientNames(x),
          accountId: x.accountId,
          threadId: x.threadId,
          name: /^re:/i.test(x.name) ? x.name : 'Re: ' + x.name,
          body: '',
          kind: 'reply',
          signature: demoMailSignature(sender.email),
          quotedText: `${x.from} wrote:\n\n${x.body}`,
        });
        break;
      }
      case 'forward':
        setDraft({
          senderAccountId: mailAccount(x.accountId)?.id,
          to: '',
          name: /^fwd:/i.test(x.name) ? x.name : 'Fwd: ' + x.name,
          body: `\n\n---------- Forwarded message ---------\nFrom: ${x.from}\nDate: ${mailTimestamp(x).full}\nSubject: ${x.name}\nTo: ${x.to || address}\n\n${x.body}`,
          files: x.files || [],
          localAttachments: x.localAttachments,
        });
        break;
      case 'unread':
        patch(id, mailActionFields(x, x.unread ? 'read' : 'unread'));
        if (!x.unread) closeDetail();
        setStatus(x.unread ? '已标记为已读。' : '已标记为未读。');
        break;
      case 'task':
        patch(id, { taskAdded: x.taskAdded ? null : new Date().toISOString() });
        setStatus(
          x.taskAdded ? '已移除邮件的本地待办。' : '已标记为本地待办，未连接 Google Tasks。',
        );
        break;
      case 'popout': {
        if (!openMailWindow(demoThreadRouteId(x))) {
          setStatus('浏览器拦截了新窗口，请允许此站点弹出窗口。');
        }
        break;
      }
      case 'star':
        patch(id, mailActionFields(x, x.star ? 'unstar' : 'star'));
        break;
      case 'rowSnooze':
        snooze(value, x);
        break;
      case 'rowLabel':
        toggleLabel(value, x);
        break;
      case 'move':
        patch(id, { folder: value, snoozeUntil: null });
        setStatus(`已移到「${value}」。`);
        break;
      case 'copyId':
      case 'copyLink': {
        const link = action === 'copyLink';
        const threadId = demoThreadRouteId(x);
        void copyText(link ? new URL(mailLocation(threadId), location.origin).href : threadId).then((ok) =>
          setStatus(
            ok ? (link ? '已复制线程链接。' : '已复制线程 ID。') : '浏览器未允许复制。',
          ),
        );
        break;
      }
      case 'contactCopy':
        if (value)
          void copyText(value).then((ok) =>
            setStatus(ok ? '已复制到剪贴板。' : '浏览器未允许复制。'),
          );
        break;
      case 'contactDraft':
        if (value) setDraft({ to: value, name: '', body: '' });
        break;
    }
  }
  function toggleLabel(tag, x = read) {
    if (isMailWorkflowView(tag)) {
      const rows = load();
      const next = toggleMailWorkflowLabel(rows, x.id, tag);
      if (next !== rows) commit(next);
      return;
    }
    const tags = x.labels ?? [];
    patch(x.id, {
      labels: tags.includes(tag) ? tags.filter((item) => item !== tag) : [...tags, tag],
    });
  }
  function snooze(hours, x = read) {
    setNow(Date.now());
    patch(x.id, {
      folder: '收件箱',
      snoozeUntil: hours ? Date.now() + hours * 60 * 60 * 1000 : null,
    });
    closeDetail();
    setStatus(hours ? `已稍后处理，${hours} 小时后重新显示在收件箱。` : '已取消稍后处理。');
  }
  function editDraft(x) {
    setDraft({
      id: x.id,
      to: x.to || '',
      cc: x.cc || '',
      bcc: x.bcc || '',
      kind: x.kind,
      signature: x.signature ?? null,
      recipientNames: x.recipientNames,
      name: x.name,
      body: x.body,
      editorState: x.editorState,
      quotedText: x.quotedText,
      files: x.files,
      localAttachments: x.localAttachments,
      accountId: x.accountId,
      senderAccountId: x.senderAccountId,
      threadId: x.threadId,
    });
  }
  function changeSender(id) {
    const sender = mailAccount(id);
    if (!sender) return;
    setDraft((current) => {
      if (!current || current.saving) return current;
      const previous = draftSender(current);
      return {
        ...current,
        senderAccountId: sender.id,
        signature:
          current.signature === demoMailSignature(previous.email)
            ? demoMailSignature(sender.email)
            : current.signature,
      };
    });
  }
  async function deliverDraft(mode, scheduleAt) {
    if (deliveryLock.current || draft.imagePending || (!draft.body.trim() && !draft.files?.length))
      return;
    if (mode !== 'draft' && !hasMailAddress(draft.to)) return;
    if (mode === 'schedule' && !(Number.isFinite(scheduleAt) && scheduleAt > Date.now())) {
      setDraft((current) => ({ ...current, saveError: '请选择晚于当前时间的日期。' }));
      return;
    }
    deliveryLock.current = true;
    setDraft((current) => ({ ...current, saving: true }));
    const targetFolder =
      mode === 'send' ? '已发送' : mode === 'schedule' ? scheduledFolder : '草稿';
    const messageTime = new Date(mode === 'schedule' ? scheduleAt : Date.now());
    const newAttachments = (draft.localAttachments || []).filter(({ file }) => file);
    const sender = draftSender(draft);
    const fields = {
      to: draft.to.trim(),
      cc: draft.cc?.trim() || '',
      bcc: draft.bcc?.trim() || '',
      kind: draft.kind,
      signature: draft.signature,
      recipientNames: draft.recipientNames,
      files: draft.files || [],
      localAttachments: draft.localAttachments?.map(({ id, name, size }) => ({ id, name, size })),
      fromEmail: sender.email,
      fromName: sender.name,
      senderAccountId: sender.id,
      // Keep the reply target in an unsent draft, but never join a thread in another mailbox.
      accountId: mode === 'draft' ? draft.accountId : sender.id,
      threadId: mode === 'draft' || sender.id === draft.accountId ? draft.threadId : undefined,
      name: draft.name.trim() || '无主题',
      body: draft.body.trim(),
      editorState: draft.editorState,
      quotedText: draft.quotedText,
      time: '刚刚',
      ...localMailTime(messageTime),
      folder: targetFolder,
      scheduleAt: mode === 'schedule' ? scheduleAt : null,
      localDelivery: mode !== 'draft',
    };
    try {
      await storeLocalAttachments(newAttachments);
      const rows = load();
      const next = draft.id
        ? rows.map((message) => (message.id === draft.id ? { ...message, ...fields } : message))
        : [
            {
              ...fields,
              id: 'YX-local-' + Date.now(),
              from: '我',
              direction: 'outgoing',
              unread: false,
            },
            ...rows,
          ];
      if (!commit(next, { requirePersistence: true })) throw new Error('Local storage unavailable');
    } catch {
      await removeLocalAttachments(newAttachments).catch(() => {});
      setDraft((current) => ({
        ...current,
        saving: false,
        saveError: '无法保存到浏览器。请检查本地存储，或删减附件后重试，编辑内容仍在。',
      }));
      return;
    } finally {
      deliveryLock.current = false;
    }
    setDraft(null);
    changeFolder(targetFolder);
    setStatus(
      mode === 'send'
        ? '演示邮件已移到「已发送」，没有实际发信。'
        : mode === 'schedule'
          ? `已安排 ${scheduleDate.format(scheduleAt)} 本地演示发送，不会实际发信。`
          : '草稿已保存在这台浏览器，未发送。',
    );
  }
  function cancelSchedule(message) {
    const next = load().map((item) =>
      item.id === message.id
        ? { ...item, folder: '草稿', scheduleAt: null, localDelivery: false }
        : item,
    );
    if (!commit(next, { requirePersistence: true })) {
      setStatus('本地存储不可用，未取消定时。');
      return;
    }
    changeFolder('草稿');
    editDraft(message);
  }
  const rows = items
    .filter(
      (x) =>
        (workflowView
          ? matchesMailWorkflow(x, view)
          : folder === '未读'
            ? inInbox(x) && x.unread
            : folder === '所有邮件'
              ? inAllMail(x)
              : folder === '收藏'
                ? x.star && x.folder !== '废纸篓'
                : folder === '收件箱'
                  ? inInbox(x)
                  : folder === '提醒'
                    ? isSnoozed(x) || (x.taskAdded && x.folder !== '废纸篓')
                    : x.folder === folder) &&
        matches(q, x.name, x.from, x.body, x.tag, ...(x.labels ?? [])),
    )
    .sort((a, b) =>
      !workflowView && folder === '收件箱'
        ? (isSnoozed(b) ? 0 : b.snoozeUntil || 0) - (isSnoozed(a) ? 0 : a.snoozeUntil || 0) ||
          dateOf(b).localeCompare(dateOf(a))
        : dateOf(b).localeCompare(dateOf(a)),
    );
  const visibleThreads = groupMailRows(threads, rows);
  const selected = visibleThreads.filter(({ mail }) => picked.has(mail.id));
  const selectedMessageIds = new Set(selected.flatMap(({ ids }) => ids));
  const selecting = !read && !attachments && selected.length > 0;
  function clearSelection() {
    setPicked(new Set());
    setBulkMenuOpen(false);
  }
  function toggleSelection(id) {
    setPicked((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function applyBatch(action, label) {
    const { rows: next, count } = applyMailBatch(load(), selectedMessageIds, action);
    if (count) commit(next);
    clearSelection();
    setStatus(count ? `已对 ${count} 封邮件执行「${label}」。` : '所选邮件没有需要变更的项目。');
  }
  useEffect(() => {
    if (attachments || connect || draft || read) return;
    function onListKey(event) {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        (target !== document.body && !workspace.current?.contains(target)) ||
        hasOpenKeyboardLayer()
      )
        return;
      const action = matchShortcut(event, mailListBindings, { allowCheckbox: true });
      if (action === 'selectAll' && rows.length) {
        event.preventDefault();
        setPicked(new Set(visibleThreads.map(({ mail }) => mail.id)));
        setBulkMenuOpen(false);
      } else if (action === 'bulkMenu' && selecting) {
        event.preventDefault();
        setBulkMenuOpen(true);
      } else if (action === 'clear' && selecting) {
        event.preventDefault();
        clearSelection();
      }
    }
    // Selected-mail actions claim Ctrl+K before the window-level global search.
    return listenForShortcuts(document, onListKey, { capture: true });
  });
  const dateViewTime = new Date();
  const group = dateGroup(dateViewTime);
  const groups = visibleThreads.reduce((m, entry) => {
    const x = entry.mail;
    const key = group(
      folder === '收件箱' && x.snoozeUntil && !isSnoozed(x)
        ? dayKey(new Date(x.snoozeUntil))
        : dateOf(x),
    );
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(entry);
    return m;
  }, new Map());
  const files = items
    .filter((x) => x.folder !== '草稿' && x.folder !== '废纸篓')
    .flatMap((x) =>
      (x.files || [])
        .filter((f) => matches(q, f, x.from, x.name, dateOf(x)))
        .map((name) => ({ x, name })),
    )
    .sort((a, b) => dateOf(b.x).localeCompare(dateOf(a.x)));
  return (
    <WorkspaceSplit
      className="mx"
      ref={workspace}
      sheetEdges={read || attachments ? 'start' : 'start end'}
    >
      <MailSidebar
        folder={attachments || workflowView ? null : folder}
        query={q}
        searchLabel={attachments ? '搜索附件' : '搜索邮件'}
        onSearch={(value) => {
          if (read) closeDetail();
          setQ(value);
          setStatus('');
          clearSelection();
        }}
        onCompose={() => {
          clearSelection();
          setDraft({ to: '', name: '', body: '' });
        }}
        accounts={example ? inboxMailAccounts : []}
        selected={example ? defaultMailAccount : null}
        composeDisabled={!example}
        onConnect={example ? () => setConnect(true) : onConnectAccount}
        onFolderChange={changeFolder}
        note={example ? '当前演示账号 · 未连接邮箱服务' : undefined}
        status={example ? '演示邮箱 · 未连接 Nylas' : undefined}
        unreadCount={count}
        totalCount={items.filter(inAllMail).length}
      />
      <WorkspaceSplitMain className="mx-main" ref={navigation.detail} aria-label={listTitle}>
        {read ? (
          <header className="mx-toolbar workspace-split-toolbar">
            <div className="mx-heading">
              <WorkspaceAction
                className="mx-back"
                onClick={closeDetail}
                aria-label="返回列表"
                aria-keyshortcuts={ariaShortcut(mailNavigationBindings.back)}
              >
                <ArrowLeft className="size-4.25" />
              </WorkspaceAction>
              <h1>邮件详情</h1>
            </div>
          </header>
        ) : (
          <h1 className="sr-only">{listTitle}</h1>
        )}
        {status && (
          <div className="mx-notice" role="status">
            <Check className="size-3.75" />
            {status}
          </div>
        )}
        <div
          className={`mx-scroll workspace-split-scroll glide-list${!read && !attachments ? ' mx-message-list workspace-pane-inset workspace-scroll-no-gutter' : ''}${selecting ? ' mx-selecting' : ''}`}
          {...bindings}
          key={read?.id ?? listTitle}
          ref={!read && !attachments ? navigation.list : undefined}
        >
          <ListGlide hover={hover} />
          {read ? (
            <article className="mx-letter mx-thread-letter workspace-content-width" data-content-width="reading">
              <MailDetailActions
                message={withMailWorkflowLabels(threads, read)}
                onAction={runAction}
                labels={labels}
                onLabel={toggleLabel}
                onSnooze={snooze}
              />
              <MailThreadHeader
                title={read.name}
                message={withMailWorkflowLabels(threads, read)}
                messages={thread}
                ownAddress={mailAccount(read.accountId)?.email ?? address}
                labels={labels}
                onLabel={toggleLabel}
                onAction={runAction}
                onContactCopy={(value) => runAction('contactCopy', read, value)}
                onContactDraft={(value) => runAction('contactDraft', read, value)}
                blockedSenders={blockedSenders}
                blockSender={demoBlockSender(thread, mailAccount(read.accountId)?.email ?? address)}
                onBlockSender={({ sender, moveToSpam }) => {
                  const normalizedEmail = sender.email.trim().toLowerCase();
                  setBlockedSenders((prev) => [
                    { email: normalizedEmail, name: sender.name || normalizedEmail, blockedAt: new Date().toISOString() },
                    ...prev.filter((item) => item.email !== normalizedEmail),
                  ]);
                  if (moveToSpam) patch(read.id, { folder: '垃圾邮件' });
                  setStatus(moveToSpam ? '已屏蔽该发件人并将当前邮件移入垃圾邮件。' : '已屏蔽该发件人。');
                }}
                onUnblockSender={(email) => {
                  const normalizedEmail = email.trim().toLowerCase();
                  setBlockedSenders((prev) => prev.filter((item) => item.email !== normalizedEmail));
                  setStatus('已取消屏蔽。');
                }}
              />
              <MailThreadReader
                messages={thread}
                focusId={read.id}
                address={mailAccount(read.accountId)?.email ?? address}
                onAction={runAction}
                onOpened={(message) => {
                  if (message.unread) patch(message.id, { unread: false });
                }}
              />
              {read.folder === '草稿' && (
                <div className="mx-letter-buttons">
                  <WorkspaceAction onClick={() => editDraft(read)}>
                    <FileText className="size-3.75" /> 编辑草稿
                  </WorkspaceAction>
                </div>
              )}
              {read.folder === scheduledFolder && read.scheduleAt && (
                <div className="mx-letter-buttons">
                  <small>本地演示发送：{scheduleDate.format(read.scheduleAt)}</small>
                  <WorkspaceAction type="button" onClick={() => cancelSchedule(read)}>
                    <Clock className="size-3.75" /> 取消定时并编辑
                  </WorkspaceAction>
                </div>
              )}
            </article>
          ) : threadRouteId ? (
            <div className="mx-attach-note">
              <p>当前数据来源中找不到这封邮件。</p>
              <Button type="button" variant="outline" onClick={closeDetail}>返回邮件列表</Button>
            </div>
          ) : attachments ? (
            <>
              <div className="mx-attach-note">
                按文件名、客户或日期查找。点击一行打开原邮件。当前仅为演示附件记录。
              </div>
              {files.map(({ x, name }) => (
                <WorkspaceAction
                  key={x.id + name}
                  data-glide-row={x.id + name}
                  data-hovered={isHovered(x.id + name)}
                  className="mx-attach"
                  onClick={() => open(x)}
                >
                  <span className="mx-attach-icon">
                    <FileText className="size-4.25" />
                  </span>
                  <span>
                    <strong>{name}</strong>
                    <small>
                      {x.from} · {x.name}
                    </small>
                  </span>
                  <MailDate message={x} compactOnNarrow />
                  <ArrowRight className="size-4" />
                </WorkspaceAction>
              ))}
              {!files.length && <p className="empty">没有匹配的附件。</p>}
            </>
          ) : (
            <>
              {Array.from(groups, ([group, messages]) => (
                <section key={group} className="mx-group" aria-label={group}>
                  <h2>{group}</h2>
                  {messages.map(({ mail: x, count: threadCount, unread }) => (
                    <MailListRow
                      key={x.id}
                      message={withMailWorkflowLabels(threads, x)}
                      unread={unread}
                      showUnreadDot={showUnreadCount}
                      count={threadCount}
                      hasAttachments={x.files?.length > 0}
                      hovered={isHovered(x.id)}
                      picked={picked.has(x.id)}
                      selecting={selecting}
                      blockedSenders={blockedSenders}
                      blockSender={demoBlockSender(readMailThread(threads, x), mailAccount(x.accountId)?.email ?? address)}
                      onBlockSender={({ sender, moveToSpam }) => {
                        const normalizedEmail = sender.email.trim().toLowerCase();
                        setBlockedSenders((prev) => [
                          { email: normalizedEmail, name: sender.name || normalizedEmail, blockedAt: new Date().toISOString() },
                          ...prev.filter((item) => item.email !== normalizedEmail),
                        ]);
                        if (moveToSpam) patch(x.id, { folder: '垃圾邮件' });
                        setStatus(moveToSpam ? '已屏蔽该发件人并将当前邮件移入垃圾邮件。' : '已屏蔽该发件人。');
                      }}
                      onUnblockSender={(email) => {
                        const normalizedEmail = email.trim().toLowerCase();
                        setBlockedSenders((prev) => prev.filter((item) => item.email !== normalizedEmail));
                        setStatus('已取消屏蔽。');
                      }}
                      onToggle={() => toggleSelection(x.id)}
                      onOpen={() => open(x)}
                      onAction={(action, target, value) => {
                        if (action === 'copySubject') {
                          void copyText(target?.name ?? '');
                          setStatus('已复制邮件标题。');
                          return;
                        }
                        runAction(action, target, value);
                      }}
                    />
                  ))}
                </section>
              ))}
              {!rows.length && (
                <p className="empty">
                  {sourceNotice ||
                    (workflowView && !q.trim()
                      ? `暂无${view}邮件。可在邮件的「标签」菜单标记。`
                      : example || q.trim()
                        ? '没有匹配的邮件。'
                        : '暂无邮件。')}
                </p>
              )}
            </>
          )}
        </div>
        {selecting && (
          <MailBulkToolbar
            messages={rows.filter((row) => selectedMessageIds.has(row.id))}
            selectionCount={selected.length}
            open={bulkMenuOpen}
            setOpen={setBulkMenuOpen}
            onClear={clearSelection}
            onApply={applyBatch}
          />
        )}
      </WorkspaceSplitMain>
      {connect && (
        <Modal title="连接其他账号 · 演示" close={() => setConnect(false)}>
          <form
            className="compose"
            onSubmit={(event) => {
              event.preventDefault();
              setStatus(
                `已演示连接 ${accountEmail} 的操作；尚未接入邮箱授权服务，未建立真实连接。`,
              );
              setConnect(false);
              setAccountEmail('');
            }}
          >
            <p>当前尚未接入邮箱授权服务。这里只演示连接入口，不收集密码、不建立真实连接。</p>
            <label>
              邮箱地址
              <WorkspaceInput
                type="email"
                required
                value={accountEmail}
                onChange={(event) => setAccountEmail(event.target.value)}
                placeholder="name@example.com"
              />
            </label>
            <WorkspaceAction type="submit" className="primary">
              模拟连接
            </WorkspaceAction>
          </form>
        </Modal>
      )}
      {draft && (
        <Modal
          title={draft.id ? '编辑草稿' : draft.kind === 'reply' ? '回复邮件' : '写邮件'}
          close={() => {
            if (!draft.saving) setDraft(null);
          }}
          width="wide"
          dismissDisabled={draft.saving}
          contentClassName="mx-mail-compose-dialog"
          headerVariant="gradient"
        >
          <MailComposeForm
            draft={draft}
            accounts={demoMailAccounts}
            sender={draftSender(draft)}
            directory={recipientDirectory}
            onSenderChange={changeSender}
            onChange={(fields) =>
              setDraft((current) => current && { ...current, saveError: '', ...fields })
            }
            onDeliver={deliverDraft}
          />
        </Modal>
      )}
    </WorkspaceSplit>
  );
}
