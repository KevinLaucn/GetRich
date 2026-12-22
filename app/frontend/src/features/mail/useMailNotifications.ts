import { useEffect, useRef, type MutableRefObject } from 'react';
import { NOTIFICATION_INTERACTION_POLICY, notify } from '@/components/common/notifications';
import { isMailThreadId, mailThreadIdFromLocation, mailThreadPath, taskDetailPath } from '@/config/page-paths';
import { mailNotificationContent } from '../../../../contracts/mail/notification-content.mjs';
import { appQueryClient, broadcastQueryInvalidation, queryKeys } from '@/lib/query-client';
import { invalidatePagedListHeads } from '@/lib/list/head-refresh';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import {
  acknowledgeForegroundMail,
  activeMailPush,
  isMailForeground,
  mailForegroundLock,
  mailPushChange,
  reserveForegroundMail,
  watchForegroundNotifications,
} from '@/services/mail-web-push';
import {
  notifyNewMail,
  playNotificationSound,
  primeNotificationSound,
} from '@/services/browser-notifications';
import { quietHoursActive } from '@/services/notification-preferences';
import {
  readNylasContactPicture,
  readNylasMailAccounts,
  readNylasNotificationPreview,
} from '@/services/integrations/nylas';
import type {
  ForegroundMailPayload,
  MailPreviewItem,
  WorkspaceNotificationPayload,
} from '@/services/http-client';
import { usesLocalAccountApi } from '@/services/auth/account-session';

const interval = 60_000;

function refreshDesktopMailbox(account: string | null | undefined): void {
  if (account && isDesktopRuntime()) {
    void desktopPlatform.triggerMailSync(account).catch(() => {});
  }
}

export interface MailNotificationProfile {
  mailNotificationsEnabled?: boolean;
  chatNotificationsEnabled?: boolean;
  taskNotificationsEnabled?: boolean;
  mailNotificationScope?: string;
  mailNotificationPreview?: boolean;
  mailNotificationSound?: boolean;
  browserNotificationsEnabled?: boolean;
  quietHoursEnabled?: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
}

const mailSendFailedPath = '/app/mail?tab=sent';

function resolveNotificationPath(event: WorkspaceNotificationPayload): string {
  if (event.path === '/app/settings/mail') {
    return '/app/settings/mail';
  }
  if (event.kind === 'mail_new' && event.path === mailSendFailedPath) {
    return mailSendFailedPath;
  }
  const target = event.target;
  if (target.type === 'mail_thread' && isMailThreadId(target.threadId)) {
    return mailThreadPath(target.threadId);
  }
  if (target.type === 'chat_conversation') {
    const conv = `${target.accountId}:${target.conversationId}`;
    return target.conversationId ? `/app/chat?conversation=${encodeURIComponent(conv)}` : '/app/chat';
  }
  if (target.type === 'chat_inbox') {
    return '/app/chat';
  }
  if (target.type === 'task_detail') {
    return target.taskId ? taskDetailPath(target.taskId) : '/app/tasks';
  }
  return '/app/mail';
}

function canNotify(profile: MailNotificationProfile, accountId: string): boolean {
  return (
    profile.mailNotificationsEnabled !== false &&
    (!profile.mailNotificationScope || ['all', accountId].includes(profile.mailNotificationScope)) &&
    !quietHoursActive(profile)
  );
}

const mailBurstBuckets = new Map<string, { timer: number; ids: Set<string> }>();

function showMailCard({
  id,
  accountId,
  title,
  subtitle,
  description,
  path,
  email,
  avatarSrc,
  allowPreview = true,
}: {
  id: string;
  accountId?: string;
  title: string;
  subtitle?: string;
  description: string;
  path?: string;
  email?: string;
  avatarSrc?: string;
  allowPreview?: boolean;
}): void {
  if (accountId) {
    const bucket = mailBurstBuckets.get(accountId);
    if (bucket) {
      bucket.ids.add(id);
      window.clearTimeout(bucket.timer);
      bucket.timer = window.setTimeout(() => mailBurstBuckets.delete(accountId), NOTIFICATION_INTERACTION_POLICY.aggregationWindowMs);
      if (bucket.ids.size > 1) {
        notify.show({
          id: `mail-agg:${accountId}`,
          event: 'mailReceived',
          source: 'mail',
          tone: 'info',
          title: `收到 ${bucket.ids.size} 封新邮件`,
          description: allowPreview ? `最新：${title}${subtitle ? ` · ${subtitle}` : ''}` : '请前往收件箱查看新邮件。',
          href: '/app/mail',
          linkLabel: '查看收件箱',
        });
        return;
      }
    } else {
      const ids = new Set([id]);
      const timer = window.setTimeout(() => mailBurstBuckets.delete(accountId), NOTIFICATION_INTERACTION_POLICY.aggregationWindowMs);
      mailBurstBuckets.set(accountId, { timer, ids });
    }
  }
  notify.show({
    id: `mail-new:${id}`,
    event: 'mailReceived',
    source: 'mail',
    tone: 'info',
    title,
    subtitle,
    description,
    email,
    avatarSrc,
    href: path,
    linkLabel: subtitle ? `打开邮件线程：${subtitle}` : '打开邮件线程',
  });
}

function reportOnce(
  accountId: string,
  message: MailPreviewItem,
  latest: MutableRefObject<MailNotificationProfile>,
  signal: AbortSignal,
  usesPush: () => boolean,
): Promise<void> {
  const key = 'getrich-notified:' + accountId;
  const deliver = async (): Promise<void> => {
    if (signal.aborted || usesPush() || !canNotify(latest.current, accountId)) return;
    const foreground = isMailForeground();
    if (!foreground) {
      if (latest.current.browserNotificationsEnabled !== true) return;
      const locks = await navigator.locks?.query().catch(() => null);
      if (
        signal.aborted ||
        usesPush() ||
        (!isMailForeground() && locks?.held?.some(({ name }) => name === mailForegroundLock))
      ) {
        return;
      }
    }
    const path =
      message.threadId && isMailThreadId(message.threadId)
        ? mailThreadPath(message.threadId)
        : undefined;
    let avatarSrc: string | undefined;
    if (
      isMailForeground() &&
      latest.current.mailNotificationPreview !== false &&
      message.senderEmail
    ) {
      avatarSrc = await readNylasContactPicture(accountId, message.senderEmail, signal)
        .then((res) => res?.url || undefined)
        .catch(() => undefined);
    }
    if (signal.aborted || usesPush() || !canNotify(latest.current, accountId)) return;
    const inApp = isMailForeground();
    if (!inApp && latest.current.browserNotificationsEnabled !== true) return;
    try {
      const seen = JSON.parse(localStorage.getItem(key) ?? '[]') as string[];
      if (seen.includes(message.id)) return;
      localStorage.setItem(key, JSON.stringify([message.id, ...seen].slice(0, 40)));
    } catch {
      /* This tab can still notify if storage is blocked. */
    }
    if (!inApp) {
      notifyNewMail(
        { ...latest.current, mailNotificationSound: false },
        { ...message, accountId, path },
      );
      return;
    }
    if (latest.current.mailNotificationSound === true) playNotificationSound();
    const showContent = latest.current.mailNotificationPreview !== false;
    showMailCard({
      id: message.id,
      ...mailNotificationContent(latest.current, message),
      path,
      email: showContent ? message.senderEmail : '',
      avatarSrc: showContent ? avatarSrc : undefined,
    });
  };
  if (navigator.locks) return navigator.locks.request(key, deliver).then(() => undefined);
  return deliver();
}

export function useMailNotifications(active: boolean, profile: MailNotificationProfile): void {
  const latest = useRef(profile);
  const mailEnabled = profile.mailNotificationsEnabled !== false;
  const enabled =
    active && (mailEnabled || (usesLocalAccountApi && profile.chatNotificationsEnabled !== false));
  useEffect(() => {
    latest.current = profile;
  }, [profile]);
  useEffect(() => {
    if (!enabled || !profile.mailNotificationSound) return;
    const unlock = () => primeNotificationSound();
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, [enabled, profile.mailNotificationSound]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const baselines = new Map<string, { time: number; ids: Set<string> }>();
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let push = false;
    let stream: (() => void) | undefined;
    let focusLock: AbortController | undefined;
    let generation = 0;
    const usesPush = () => push;
    const updateLock = () => {
      if (!isMailForeground()) {
        focusLock?.abort();
        focusLock = undefined;
        return;
      }
      if (focusLock || !navigator.locks) return;
      const held = new AbortController();
      focusLock = held;
      void navigator.locks
        .request(
          mailForegroundLock,
          { mode: 'shared', signal: held.signal },
          () =>
            held.signal.aborted
              ? undefined
              : new Promise<void>((resolve) =>
                  held.signal.addEventListener('abort', () => resolve(), { once: true }),
                ),
        )
        .catch(() => {});
    };
    const invalidateAccountMail = (accountId: string) => {
      refreshDesktopMailbox(accountId);
      void invalidatePagedListHeads(appQueryClient, queryKeys.mail.lists(accountId));
      void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.threads(accountId) });
      void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.unreadCount(accountId) });
      void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.totalCount(accountId) });
      broadcastQueryInvalidation(queryKeys.mail.unreadCount(accountId));
    };

    const onMail = async ({
      id,
      account,
      path,
      title,
      subtitle,
      description,
      receipt,
    }: ForegroundMailPayload) => {
      if (
        typeof id !== 'string' ||
        typeof receipt !== 'string' ||
        typeof path !== 'string' ||
        !path.startsWith('/app/mail?thread=') ||
        !mailThreadIdFromLocation('/app/mail', path.slice('/app/mail'.length))
      ) {
        return;
      }
      if (signal.aborted || !isMailForeground()) return;
      if (typeof account === 'string' && account) {
        invalidateAccountMail(account);
      }
      if (!canNotify(latest.current, account)) {
        void acknowledgeForegroundMail(receipt);
        return;
      }
      const claimed = await reserveForegroundMail(id);
      if (claimed === null) return;
      if (signal.aborted || !isMailForeground()) {
        if (claimed) void reserveForegroundMail(id, 'release');
        else void acknowledgeForegroundMail(receipt);
        return;
      }
      if (claimed && canNotify(latest.current, account)) {
        const content =
          latest.current.mailNotificationPreview === false
            ? mailNotificationContent(latest.current)
            : { title, subtitle, description };
        showMailCard({ id, accountId: account, path, allowPreview: latest.current.mailNotificationPreview !== false, ...content });
        if (latest.current.mailNotificationSound === true) playNotificationSound();
        await reserveForegroundMail(id, 'commit');
      }
      void acknowledgeForegroundMail(receipt);
    };
    const onNotification = async (event: WorkspaceNotificationPayload) => {
      if (signal.aborted || !isMailForeground()) return;
      const isSendFailure = event.kind === 'mail_new' && event.path === mailSendFailedPath;
      if (event.kind === 'mail_new' && !isSendFailure) {
        invalidateAccountMail(event.sourceAccountId);
      } else if (event.kind === 'chat_message') {
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.social.all });
        broadcastQueryInvalidation(queryKeys.social.all);
      } else if (event.kind === 'task_reminder') {
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
        broadcastQueryInvalidation(queryKeys.tasks.all);
      }
      const isHealthAlert = event.path === '/app/settings/mail' || isSendFailure;
      const allowed =
        !quietHoursActive(latest.current) &&
        (isHealthAlert
          ? latest.current.mailNotificationsEnabled !== false
          : event.kind === 'mail_new'
            ? canNotify(latest.current, event.sourceAccountId)
            : event.kind === 'chat_message'
              ? latest.current.chatNotificationsEnabled !== false
              : latest.current.taskNotificationsEnabled !== false);
      if (!allowed) {
        void acknowledgeForegroundMail(event.receipt);
        return;
      }
      const claimed = await reserveForegroundMail(event.id);
      if (claimed === null) return;
      if (signal.aborted || !isMailForeground()) {
        if (claimed) void reserveForegroundMail(event.id, 'release');
        else void acknowledgeForegroundMail(event.receipt);
        return;
      }
      if (claimed) {
        const previewAllowed = latest.current.mailNotificationPreview !== false && !event.previewRedacted;
        const path = resolveNotificationPath(event);
        // Terminal alerts contain no mail preview at all, only status.
        const title = previewAllowed || isSendFailure
          ? event.title
          : event.kind === 'chat_message'
            ? '收到新私信'
            : event.kind === 'task_reminder'
              ? '任务提醒'
              : '收到新邮件';
        const subtitle = previewAllowed ? event.subtitle ?? undefined : undefined;
        const description = previewAllowed || isSendFailure
          ? event.description
          : event.kind === 'chat_message'
            ? '您有一条新私信。'
            : event.kind === 'task_reminder'
              ? '您有一条新的任务提醒。'
              : '您有一封新邮件。';
        const jobId = isSendFailure
          ? event.id.replace(/^([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/, '$1-$2-$3-$4-$5')
          : null;
        notify.show({
          id: jobId ? `mail-outbox:${jobId}` : `${event.kind}:${event.id}`,
          event:
            isSendFailure
              ? 'mailSendFailed'
              : path === '/app/settings/mail'
              ? 'systemCriticalError'
              : event.kind === 'chat_message'
                ? 'chatReceived'
                : event.kind === 'mail_new'
                  ? 'mailReceived'
                  : 'info',
          source:
            path === '/app/settings/mail'
              ? 'system'
              : event.kind === 'chat_message'
                ? 'chat'
                : event.kind === 'mail_new'
                  ? 'mail'
                  : 'system',
          tone: isHealthAlert ? 'error' : 'info',
          title,
          subtitle,
          description,
          channel: event.channel ?? undefined,
          href: path,
          linkLabel:
            isSendFailure
              ? '查看已发送'
              : path === '/app/settings/mail'
              ? '查看健康摘要'
              : event.kind === 'chat_message'
                ? '打开会话'
                : event.kind === 'task_reminder'
                  ? '打开任务详情'
                  : '打开邮件线程',
        });
        if (latest.current.mailNotificationSound === true) playNotificationSound();
        await reserveForegroundMail(event.id, 'commit');
      }
      void acknowledgeForegroundMail(event.receipt);
    };
    async function reconcile(): Promise<void> {
      const version = ++generation;
      updateLock();
      if (!isMailForeground()) {
        stream?.();
        stream = undefined;
      }
      const next =
        latest.current.browserNotificationsEnabled === true && (await activeMailPush());
      if (signal.aborted || version !== generation) return;
      if (push !== next) baselines.clear();
      push = next;
      if (usesLocalAccountApi && isMailForeground()) {
        stream ??= watchForegroundNotifications(onMail, onNotification);
      } else if (stream) {
        stream();
        stream = undefined;
      }
      if (mailEnabled && !push) void poll();
    }
    async function poll(): Promise<void> {
      if (pending || signal.aborted || push) return;
      pending = true;
      clearTimeout(timer);
      try {
        const { accounts } = await readNylasMailAccounts(signal);
        if (signal.aborted) return;
        await Promise.allSettled(
          accounts.map(async ({ id }) => {
            const scope = latest.current.mailNotificationScope;
            if (scope && scope !== 'all' && scope !== id) {
              baselines.delete(id);
              return;
            }
            const { messages } = (await readNylasNotificationPreview(id, signal)) as {
              messages: Array<{
                id: string;
                timestamp: number;
                sender: string;
                senderEmail: string;
                subject: string;
                snippet: string;
                threadId?: string | null;
              }>;
            };
            if (signal.aborted) return;
            const prior = baselines.get(id);
            const newest = Math.max(
              prior?.time ?? (messages.length ? 0 : Math.floor(Date.now() / 1000)),
              ...messages.map(({ timestamp }) => timestamp),
            );
            const ids = new Set(prior?.time === newest ? prior.ids : []);
            for (const message of messages) {
              if (message.timestamp === newest) ids.add(message.id);
            }
            baselines.set(id, { time: newest, ids });
            if (!prior) return;
            const fresh = messages
              .filter(
                ({ id: msgId, timestamp }) =>
                  timestamp > prior.time || (timestamp === prior.time && !prior.ids.has(msgId)),
              )
              .sort((a, b) => a.timestamp - b.timestamp);
            for (const message of fresh) {
              await reportOnce(id, message, latest, signal, usesPush);
            }
          }),
        );
      } catch {
        // Retry at the normal interval; no mail is inferred from a failed request.
      } finally {
        pending = false;
        if (!signal.aborted) timer = setTimeout(poll, interval);
      }
    }
    const events = ['focus', 'blur', mailPushChange] as const;
    for (const event of events) window.addEventListener(event, reconcile);
    document.addEventListener('visibilitychange', reconcile);
    void reconcile();
    return () => {
      controller.abort();
      stream?.();
      focusLock?.abort();
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, reconcile);
      document.removeEventListener('visibilitychange', reconcile);
    };
  }, [enabled, mailEnabled, profile.mailNotificationScope, profile.browserNotificationsEnabled]);
}
