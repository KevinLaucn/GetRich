import { useEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react';
import { NOTIFICATION_INTERACTION_POLICY, notify } from '@/components/common/notifications';
import { isMailThreadId, mailThreadIdFromLocation, mailThreadPath, taskDetailPath } from '@/config/page-paths';
import { mailNotificationContent, recoveredMailSummaryContent } from '../../../../contracts/mail/notification-content.mjs';
import { appQueryClient, broadcastQueryInvalidation, queryKeys, getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, readSessionAuxiliaryStorage, sessionAuxiliaryStorageKey, subscribeCacheScope, writeSessionAuxiliaryStorage } from '@/lib/query-client';
import { invalidatePagedListHeads } from '@/lib/list/head-refresh';
import { invalidateTaskQueries } from '@/lib/task-cache';
import { invalidateChatNotification, setChatTransportHealth } from '@/services/chat/cache';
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
  readMailAccounts,
  readMailNotificationPreview,
} from '@/services/integrations/mail';
import type {
  ForegroundMailPayload,
  MailPreviewItem,
  WorkspaceNotificationPayload,
} from '@/services/http-client';
import { usesWebAccountApi } from '@/services/auth/account-session';
import { advanceNotificationPreview, type PreviewWatermark } from './mail-notification-preview';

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
  if (target.type === 'chat_connection_conversation') {
    const conv = `${target.connectionId}:${target.externalThreadKey}`;
    return target.externalThreadKey ? `/app/chat?conversation=${encodeURIComponent(conv)}` : '/app/chat';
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
  const scope = getMemoryCacheScope();
  const storageScope = getActiveCacheScopeKey();
  const generation = getCacheSessionGeneration();
  const current = () => !signal.aborted && Boolean(storageScope) && scope === getMemoryCacheScope();
  const key = sessionAuxiliaryStorageKey('mailNotificationSeen', storageScope, accountId);
  const deliver = async (): Promise<void> => {
    if (!current() || usesPush() || !canNotify(latest.current, accountId)) return;
    const foreground = isMailForeground();
    if (!foreground) {
      if (latest.current.browserNotificationsEnabled !== true) return;
      const locks = await navigator.locks?.query().catch(() => null);
      if (
        !current() ||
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
    // Deliver the notification without waiting for a decorative image or a
    // People search warmup. Reuse only this session/mailbox's reader cache.
    const avatarSrc = isMailForeground() && latest.current.mailNotificationPreview !== false && message.senderEmail
      ? appQueryClient.getQueryData<string | null>(queryKeys.mail.contactPicture(accountId, message.senderEmail, scope)) ?? undefined
      : undefined;
    if (!current() || usesPush() || !canNotify(latest.current, accountId)) return;
    const inApp = isMailForeground();
    if (!inApp && latest.current.browserNotificationsEnabled !== true) return;
    try {
      const stored: unknown = JSON.parse(readSessionAuxiliaryStorage('mailNotificationSeen', storageScope, accountId) ?? '[]');
      const seen = Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string').slice(0, 40) : [];
      if (seen.includes(message.id)) return;
      writeSessionAuxiliaryStorage('mailNotificationSeen', storageScope, accountId, JSON.stringify([message.id, ...seen].slice(0, 40)), generation);
    } catch {
      /* This tab can still notify if storage is blocked. */
    }
    if (!current()) return;
    if (!inApp && isDesktopRuntime()) {
      const { title, body } = mailNotificationContent(latest.current, message);
      const shown = await desktopPlatform.notifyNative({ eventId: message.id, title, body, path }).catch(() => false);
      if (shown || !current() || !isMailForeground()) return;
    } else if (!inApp) {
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
      accountId,
      allowPreview: showContent,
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
  const scopeKey = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const latest = useRef(profile);
  const mailEnabled = profile.mailNotificationsEnabled !== false;
  const enabled =
    active && (mailEnabled || (usesWebAccountApi && profile.chatNotificationsEnabled !== false));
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
    const current = () => !signal.aborted && scopeKey === getMemoryCacheScope();
    const baselines = new Map<string, PreviewWatermark>();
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
    const invalidateAccountMail = (accountId: string, threadIds: readonly string[] = []) => {
      if (!current()) return;
      refreshDesktopMailbox(accountId);
      void invalidatePagedListHeads(appQueryClient, queryKeys.mail.lists(accountId));
      for (const thread of new Set(threadIds.filter(isMailThreadId))) {
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.thread(accountId, thread) });
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.conversationMeta(accountId, thread) });
      }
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
      if (!current() || !isMailForeground()) return;
      if (typeof account === 'string' && account) {
        const id = mailThreadIdFromLocation('/app/mail', path.slice('/app/mail'.length));
        invalidateAccountMail(account, id ? [id] : []);
      }
      if (!canNotify(latest.current, account)) {
        void acknowledgeForegroundMail(receipt);
        return;
      }
      const claimed = await reserveForegroundMail(id);
      if (claimed === null) return;
      if (!current()) return;
      if (!isMailForeground()) {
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
      if (current()) void acknowledgeForegroundMail(receipt);
    };
    const onNotification = async (event: WorkspaceNotificationPayload) => {
      if (!current() || !isMailForeground()) return;
      const isSendFailure = event.kind === 'mail_new' && event.path === mailSendFailedPath;
      if (event.kind === 'mail_new' && !isSendFailure && event.path !== '/app/settings/mail') {
        invalidateAccountMail(event.sourceAccountId, event.target.type === 'mail_thread' && isMailThreadId(event.target.threadId) ? [event.target.threadId] : []);
      } else if (event.kind === 'chat_message') {
        invalidateChatNotification(event.target);
      } else if (event.kind === 'task_reminder') {
        invalidateTaskQueries();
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
      if (!current()) return;
      if (!isMailForeground()) {
        if (claimed) void reserveForegroundMail(event.id, 'release');
        else void acknowledgeForegroundMail(event.receipt);
        return;
      }
      if (claimed) {
        const previewAllowed = latest.current.mailNotificationPreview !== false && !event.previewRedacted;
        const path = resolveNotificationPath(event);
        const recoveredSummary = recoveredMailSummaryContent(event);
        // Terminal alerts contain no mail preview at all, only status.
        const title = recoveredSummary?.title ?? (previewAllowed || isSendFailure
          ? event.title
          : event.kind === 'chat_message'
            ? '收到新私信'
            : event.kind === 'task_reminder'
              ? '任务提醒'
              : '收到新邮件');
        const subtitle = previewAllowed && !recoveredSummary ? event.subtitle ?? undefined : undefined;
        const description = recoveredSummary?.description ?? (previewAllowed || isSendFailure
          ? event.description
          : event.kind === 'chat_message'
            ? '您有一条新私信。'
            : event.kind === 'task_reminder'
              ? '您有一条新的任务提醒。'
              : '您有一封新邮件。');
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
                  : recoveredSummary ? '打开收件箱' : '打开邮件线程',
        });
        if (latest.current.mailNotificationSound === true) playNotificationSound();
        await reserveForegroundMail(event.id, 'commit');
      }
      if (current()) void acknowledgeForegroundMail(event.receipt);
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
      if (!current() || version !== generation) return;
      if (push !== next) baselines.clear();
      push = next;
      if (usesWebAccountApi && isMailForeground()) {
        stream ??= watchForegroundNotifications(onMail, onNotification, signal, (open) => setChatTransportHealth(scopeKey, open));
      } else if (stream) {
        stream();
        stream = undefined;
      }
      if (mailEnabled && !push) void poll();
    }
    async function poll(): Promise<void> {
      if (pending || !current() || push) return;
      pending = true;
      clearTimeout(timer);
      try {
        const { accounts } = await readMailAccounts(signal);
        if (!current()) return;
        await Promise.allSettled(
          accounts.map(async ({ id }) => {
            const scope = latest.current.mailNotificationScope;
            if (scope && scope !== 'all' && scope !== id) {
              baselines.delete(id);
              return;
            }
            const { messages } = (await readMailNotificationPreview(id, signal)) as {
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
            if (!current()) return;
            const { watermark, fresh } = advanceNotificationPreview(baselines.get(id), messages);
            baselines.set(id, watermark);
            if (fresh.length) invalidateAccountMail(id, fresh.flatMap((message) => message.threadId ? [message.threadId] : []));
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
    const events = ['focus', 'blur', 'online', mailPushChange] as const;
    for (const event of events) window.addEventListener(event, reconcile);
    document.addEventListener('visibilitychange', reconcile);
    void reconcile();
    return () => {
      controller.abort();
      for (const bucket of mailBurstBuckets.values()) window.clearTimeout(bucket.timer);
      mailBurstBuckets.clear();
      stream?.();
      focusLock?.abort();
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, reconcile);
      document.removeEventListener('visibilitychange', reconcile);
    };
  }, [enabled, mailEnabled, profile.mailNotificationScope, profile.browserNotificationsEnabled, scopeKey]);
}
