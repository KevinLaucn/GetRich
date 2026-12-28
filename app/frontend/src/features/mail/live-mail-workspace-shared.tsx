import type { ContactSource } from '@/services/contact-identity';
import { useEffect, useState, type ReactNode } from 'react';
import { ListEmpty } from '@/components/list';
import { type OptimisticReplyItem, type OptimisticSentAttempt } from './mail-send-failures';
import { WorkspaceListHeader } from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { readMailThread, readMailRawMessage } from '@/services/integrations/mail';
import { mailFolderRoutes } from './mail-location';
import { resolveMailBlockSender, type ResolvedBlockSender } from './mail-block-sender';
import { type LiveMailComposerSpec } from './LiveMailComposer';
import { dayKey, mailClock } from './mail-time';
import { type MailThreadRevision } from './mail-read-queries';
import type { BaseThread, BlockedSender, MailMessageDetail, MailSendRequest, MailThread, Mailbox } from '@/services/http-client';

export type LiveThreadItem = MailThread;

export type LiveMessageDetail = MailMessageDetail;

export type LiveMailbox = Mailbox;

export type BlockedSenderEntry = BlockedSender;

export type OptimisticMailReply = OptimisticReplyItem<LiveMessageDetail>;

export type LocalSentAttempt = OptimisticSentAttempt & { recoveryDraft?: LiveMailComposerSpec };

export function pendingSentAttempt(payload: MailSendRequest, accountId: string): LocalSentAttempt {
  return {
    requestKey: payload.requestKey,
    accountId,
    timestamp: Math.floor(Date.now() / 1000),
    subject: payload.subject || '（无主题）',
    recipient: (payload.to ?? []).map(({ name, email }) => name || email).filter(Boolean).join('、'),
    snippet: optimisticReplySnippet(payload.body ?? ''),
    status: 'sending',
  };
}

export function optimisticReplySnippet(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

export type MailContactSelection = Required<Pick<ContactSource, 'id' | 'from' | 'email' | 'name' | 'live'>> &
  Pick<ContactSource, 'avatarUrl' | 'externalContacts'>;

export interface LiveMailSendPreferences {
  defaultSendAccount?: string;
  defaultReplyMode?: 'reply' | 'replyAll';
  undoSendSeconds?: number;
  autoArchiveOnSend?: boolean;
}

export interface LiveMailWorkspaceProps {
  accountEmail: string;
  onContactChange?: (contact: MailContactSelection | null) => void;
  renderEmpty?: (message: string) => ReactNode;
  view?: string;
  selectView?: (view: string) => void;
  showUnreadCount?: boolean;
  remoteImages?: boolean | 'manual' | 'always' | 'never';
  blockTrackers?: boolean;
  showTracking?: boolean;
  sendPreferences?: LiveMailSendPreferences;
  blockedSenders?: BlockedSenderEntry[];
  onUpdateBlockedSenders?: (next: BlockedSenderEntry[]) => Promise<boolean>;
}

export const liveViews = new Map<string, string>(
  mailFolderRoutes
    .filter((entry): entry is [string, string, string] => Boolean(entry[1]))
    .map(([name, view]) => [name, view]),
);

export const dateFields = (timestamp?: number | null): { date?: string; clock?: string } => {
  if (!timestamp) return {};
  const instant = new Date(timestamp * 1000);
  return { date: dayKey(instant), clock: mailClock(instant) };
};

export const subject = (item: { subject?: string | null }): string => item.subject || '（无主题）';

export const display = ({ name, email }: { name?: string | null; email?: string | null }): string =>
  name || email || '';

export const addressList = (items: Array<{ name?: string | null; email?: string | null }>): string =>
  items
    .map(({ name, email }) => (name && email ? `${name} <${email}>` : name || email || ''))
    .join('，');

export function getErrorInfo(err: unknown): { message: string; retryAfter?: number; code?: string } {
  if (typeof err === 'object' && err !== null) {
    const obj = err as { message?: unknown; retryAfter?: unknown; code?: unknown };
    const message =
      obj.code === 'mail_archive_unavailable'
        ? '邮件尚未同步到本地，或归档服务暂不可用。请检查 Gmail 邮件同步设置。'
        : obj.code === 'mail_sync_unavailable'
          ? '邮件同步未启用，请在设置的服务连接中开启邮件同步。'
          : typeof obj.message === 'string' && obj.message
            ? obj.message
            : '请求失败，请稍后重试。';
    return {
      message,
      retryAfter: typeof obj.retryAfter === 'number' ? obj.retryAfter : undefined,
      code: typeof obj.code === 'string' ? obj.code : undefined,
    };
  }
  return { message: '请求失败，请稍后重试。' };
}

export const folderEmptyCopy: Record<string, { title: string; description: string }> = {
  所有邮件: { title: '收件箱暂无邮件', description: '' },
  重要: { title: '暂无重要邮件', description: '' },
  其他: { title: '暂无其他邮件', description: '' },
  收藏: { title: '暂无收藏邮件', description: '标记星标或收藏的重要邮件将显示在此处。' },
  草稿: {
    title: '暂无草稿',
    description: '尚未发送的本机草稿与邮箱草稿会显示在这里。',
  },
  已发送: { title: '暂无已发送邮件', description: '您通过此工作台发送的邮件将显示在此处。' },
  定时发送: { title: '暂无定时邮件', description: '您预约稍后发送的邮件将显示在此处。' },
  提醒: { title: '暂无提醒邮件', description: '设置的待提醒跟进邮件将显示在此处。' },
  垃圾邮件: {
    title: '暂无垃圾邮件',
    description: '已连接收件箱中标记为垃圾或广告的邮件将显示在此处。',
  },
  废纸篓: { title: '废纸篓为空', description: '已删除的邮件将暂存在此处。' },
};

export function MailState({
  title,
  description,
  media,
  action,
  centered = false,
  isSearchResult = false,
}: {
  title: string;
  description?: string;
  media?: ReactNode;
  action?: ReactNode;
  centered?: boolean;
  isSearchResult?: boolean;
}) {
  return (
    <ListEmpty
      title={title}
      description={description}
      media={media}
      centered={centered}
      isSearchResult={isSearchResult}
      action={action}
    />
  );
}

export function MailLoading({ fillList = false, grouped = false }: { fillList?: boolean; grouped?: boolean }) {
  return (
    <div
      aria-busy="true"
      aria-label={fillList ? '正在读取邮件列表' : '正在读取邮件'}
    >
      {grouped && (
        <WorkspaceListHeader aria-hidden="true">
          <Skeleton aria-hidden="true" className="h-3 w-10 rounded-full motion-reduce:animate-none" />
        </WorkspaceListHeader>
      )}
      <div className={fillList ? 'mx-list-loading-rows' : 'grid gap-2'} aria-hidden="true">
        {Array.from({ length: fillList ? 8 : 4 }, (_, index) =>
          fillList ? (
            <div key={index} className="mx-list-loading-row">
              <Skeleton className="size-4 motion-reduce:animate-none" />
              <Skeleton className="mx-list-loading-line rounded-full motion-reduce:animate-none" />
            </div>
          ) : (
            <Skeleton key={index} className="h-9 w-full motion-reduce:animate-none" />
          ),
        )}
      </div>
    </div>
  );
}

export function MailReadError({ error, retry, centered = false }: { error: unknown; retry: () => void; centered?: boolean }) {
  const info = getErrorInfo(error);
  const [wait, setWait] = useState(false);
  useEffect(() => {
    if (!info.retryAfter) {
      setWait(false);
      return;
    }
    setWait(true);
    const timer = setTimeout(() => setWait(false), info.retryAfter * 1000);
    return () => clearTimeout(timer);
  }, [info.retryAfter]);
  return (
    <Alert variant="warning" className={`w-fit max-w-[min(100%,var(--width-workspace-message))] ${centered ? '' : 'mb-3 self-start'}`}>
      <AlertTitle>未能读取邮件</AlertTitle>
      <AlertDescription className="min-w-0 wrap-anywhere">
        <p>{info.message}</p>
        <Button type="button" size="sm" variant="outline" disabled={wait} onClick={retry}>
          重试
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export type OpenedThread = BaseThread & MailThreadRevision & {
  account?: string;
};

export async function readMailBlockSender(
  account: string,
  threadId: string,
  address: string,
  aliases: string[] | undefined,
  signal: AbortSignal,
): Promise<ResolvedBlockSender | null> {
  const { messages } = await readMailThread(account, threadId, null, signal);
  return resolveMailBlockSender(messages, address, aliases);
}

export async function readLatestMailSource(account: string, threadId: string, signal: AbortSignal) {
  const page = await readMailThread(account, threadId, null, signal);
  const selected = page.messages.reduce<LiveMessageDetail | null>(
    (newest, candidate) =>
      !newest || (candidate.timestamp ?? 0) > (newest.timestamp ?? 0) ? candidate : newest,
    null,
  );
  if (!selected?.id) throw new Error('没有可读取原文的邮件。');
  return readMailRawMessage(account, threadId, selected.id, signal);
}
