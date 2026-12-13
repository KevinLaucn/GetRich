import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSplit, WorkspaceSplitMain } from '@/components/common/WorkspaceSplit';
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
import {
  canUseLocalNylasEndpoint,
  readNylasMailAccounts,
  readNylasInbox,
  readNylasThread,
} from '@/services/integrations/nylas';
import { navigateTo } from '@/lib/browser-navigation';
import { workspacePaths } from '@/config/page-paths';
import { defaultMailView } from '@/config/mail-views';
import { MailSidebar, mailFolders } from './MailSidebar';
import { MailThreadReader } from './MailThreadReader';
import { MailDetailActions } from './MailDetailActions';
import { MailListRow } from './MailListRow';
import { dateBuckets, dateGroup, dayKey, mailClock } from './mail-time';
import { useLiveMailPage } from './useLiveMailPage';
import './mail-workspace.css';

const liveViews = new Map(
  mailFolders.filter(([, , view]) => view).map(([name, , view]) => [name, view]),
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

function MailLoading() {
  return (
    <div aria-busy="true" aria-label="正在读取邮件" className="grid gap-2">
      {[0, 1, 2, 3].map((index) => (
        <Skeleton key={index} className="h-9 w-full" />
      ))}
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

function LiveThread({ account, address, thread, folder, onContactChange }) {
  const fetchPage = useCallback(
    (cursor, signal) => readNylasThread(account, thread.id, cursor, signal),
    [account, thread.id],
  );
  const page = useLiveMailPage(fetchPage, 'messages');
  const messages = useMemo(
    () => [...page.entries].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)),
    [page.entries],
  );
  const latest = messages.at(-1);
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
    <article className="mx-letter mx-thread-letter workspace-reading-width">
      <MailDetailActions readOnly message={{ ...thread, star: thread.starred, folder }} />
      <h2>{subject(thread)}</h2>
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
          address={address}
          focusId={messages.at(-1).id}
          messages={messages.map((message) => ({
            ...dateFields(message.timestamp),
            id: message.id,
            name: subject(message),
            from: message.from.map(display).join('、') || '未知发件人',
            fromEmail: message.from[0]?.email,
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
            truncated: message.truncated,
            files: message.files,
          }))}
        />
      )}
    </article>
  );
}

function LiveInbox({ account, address, folder, query, opened, setOpened, onContactChange }) {
  const [notice, setNotice] = useState('');
  const view = liveViews.get(folder) ?? 'inbox';
  const fetchPage = useCallback(
    (cursor, signal) => readNylasInbox(account, cursor, signal, view),
    [account, view],
  );
  const page = useLiveMailPage(fetchPage, 'threads');
  const { hover, bindings, isHovered } = useListGlide(opened?.id ?? account, { trackWidth: true });
  const bucket = dateBuckets();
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
    <WorkspaceSplitMain className="mx-main" aria-label={opened ? '邮件详情' : folder}>
      <header className="mx-toolbar workspace-split-toolbar">
        <div className="mx-heading">
          {opened && (
            <WorkspaceAction
              type="button"
              className="mx-back"
              onClick={() => setOpened(null)}
              aria-label="返回列表"
            >
              <ArrowLeft className="size-4.25" />
            </WorkspaceAction>
          )}
          <h1>{opened ? '邮件详情' : folder}</h1>
          {!opened && (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`刷新${folder}`}
              disabled={page.pending}
              onClick={() => page.load()}
            >
              <RefreshCw aria-hidden="true" />
            </Button>
          )}
        </div>
      </header>
      {notice && (
        <p role="status" className="mx-notice">
          {notice}
        </p>
      )}
      {opened ? (
        <div className="mx-scroll workspace-split-scroll">
          <LiveThread
            key={opened.id}
            account={account}
            address={address}
            thread={opened}
            folder={folder}
            onContactChange={onContactChange}
          />
        </div>
      ) : (
        <div
          className="mx-scroll workspace-split-scroll glide-list mx-message-list workspace-pane-inset workspace-scroll-no-gutter"
          {...bindings}
        >
          <ListGlide hover={hover} />
          {page.error && <MailReadError error={page.error} retry={() => page.load(page.cursor)} />}
          {page.pending && !sorted.length && <MailLoading />}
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
                    count={item.count}
                    hasAttachments={item.hasAttachments}
                    bucket={bucket(date.date)}
                    hovered={isHovered(item.id)}
                    onOpen={() => setOpened(item)}
                    onAction={async (action) => {
                      if (action === 'open') setOpened(item);
                      if (action === 'copySubject') {
                        try {
                          await navigator.clipboard.writeText(subject(item));
                          setNotice('已复制邮件主题。');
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

function LocalInbox({ onContactChange, renderEmpty, view = defaultMailView, selectView }) {
  const page = useLiveMailPage(fetchAccounts, 'accounts');
  const [selectedId, setSelectedId] = useState(null);
  const [folder, setFolder] = useState('收件箱');
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState(null);
  const workflow = view !== defaultMailView;
  useEffect(() => {
    setOpened(null);
    setQuery('');
  }, [view]);
  const accounts = page.entries.map(({ id, email }, i) => ({
    id,
    email: email || `已授权邮箱 ${i + 1}`,
    name: '',
    initial: email?.[0]?.toUpperCase() || '邮',
  }));
  const account = accounts.find(({ id }) => id === selectedId) ?? accounts[0];
  const goSettings = () => navigateTo(`${workspacePaths.settings}/connections?category=mail`);
  if (!account) {
    if (page.pending)
      return (
        <div className="workspace-pane-inset">
          <MailLoading />
        </div>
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
        folder={workflow ? null : folder}
        query={query}
        searchLabel="搜索已加载邮件"
        onSearch={(value) => {
          setQuery(value);
          setOpened(null);
        }}
        accounts={accounts}
        selected={account}
        onAccountChange={(id) => {
          setSelectedId(id);
          setOpened(null);
          setQuery('');
          setFolder('收件箱');
          selectView?.(defaultMailView);
        }}
        onFolderChange={(name) => {
          if (folder !== name) setQuery('');
          setFolder(name);
          setOpened(null);
          selectView?.(defaultMailView);
        }}
        onConnect={goSettings}
        status="真实邮箱 · 只读"
      />
      {workflow ? (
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
          folder={folder}
          query={query}
          opened={opened}
          setOpened={setOpened}
          onContactChange={onContactChange}
        />
      )}
    </WorkspaceSplit>
  );
}

export function LiveMailWorkspace({ onContactChange, renderEmpty, view, selectView }) {
  if (!canUseLocalNylasEndpoint()) {
    return (
      <MailState
        title="真实邮件仅供 Mac mini 本机访问"
        description="请在 Mac mini 的 localhost:4180 打开邮件。局域网预览不会读取真实邮件。"
      />
    );
  }
  return (
    <LocalInbox
      onContactChange={onContactChange}
      renderEmpty={renderEmpty}
      view={view}
      selectView={selectView}
    />
  );
}
