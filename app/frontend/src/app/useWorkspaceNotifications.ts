import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react';
import { NOTIFICATION_INTERACTION_POLICY, notify } from '@/components/common/notifications';
import { isMailThreadId, mailThreadIdFromLocation, mailThreadPath, taskDetailPath } from '@/config/page-paths';
import { mailNotificationContent, recoveredMailSummaryContent } from '../../../contracts/mail/notification-content.mjs';
import { appQueryClient, broadcastQueryInvalidation, queryKeys, getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, readSessionAuxiliaryStorage, sessionAuxiliaryStorageKey, subscribeCacheScope, writeSessionAuxiliaryStorage } from '@/lib/query-client';
import { invalidatePagedListHeads } from '@/lib/list/head-refresh';
import { invalidateTaskQueries } from '@/lib/task-cache';
import { createNotificationOutput } from '@/services/notification-output';
import { invalidateChatNotification, requestChatSync, setChatTransportHealth } from '@/services/chat/cache';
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
  playNotificationSound,
  primeNotificationSound,
  systemMailTitle,
} from '@/services/browser-notifications';
import { claimNotification, waitForNotifications } from '@/services/notification-delivery';
import { quietHoursActive } from '@/services/notification-preferences';
import {
  readMailAccounts,
  readMailNotificationPreview,
} from '@/services/integrations/mail';
import type {
  ForegroundMailPayload,
  MailPreviewItem,
  NotificationClient,
  WorkspaceNotificationPayload,
} from '@/services/http-client';
import { usesAccountApi, usesWebAccountApi } from '@/services/auth/account-session';
import { advanceNotificationPreview, type PreviewWatermark } from '@/features/mail/mail-notification-preview';
import { refreshMailTracking } from '@/features/mail/useMailTracking';
import { hasMailFeedback, markMailFeedback } from '@/features/mail/mail-feedback-receipts';

const interval = 60_000;

function refreshDesktopMailbox(account: string | null | undefined): void {
  if (account && isDesktopRuntime()) {
    void desktopPlatform.triggerMailSync(account).catch(() => {});
  }
}

export interface WorkspaceNotificationProfile {
  mailNotificationsEnabled?: boolean;
  chatNotificationsEnabled?: boolean;
  taskNotificationsEnabled?: boolean;
  mailNotificationScope?: string;
  mailNotificationPreview?: boolean;
  mailNotificationSound?: boolean;
  mailOpenTrackingEnabled?: boolean;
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

function canNotify(profile: WorkspaceNotificationProfile, accountId: string): boolean {
  return (
    profile.mailNotificationsEnabled !== false &&
    (!profile.mailNotificationScope || ['all', accountId].includes(profile.mailNotificationScope)) &&
    !quietHoursActive(profile)
  );
}

function notificationTargetOpen(path: string): boolean {
  if (!isMailForeground()) return false;
  const target = new URL(path, location.origin);
  const thread = mailThreadIdFromLocation(target.pathname, target.search);
  if (thread) return thread === mailThreadIdFromLocation(location.pathname, location.search);
  if (location.pathname !== target.pathname) return false;
  const query = new URLSearchParams(location.search);
  return ['conversation', 'task'].some(key =>
    Boolean(target.searchParams.get(key)) && target.searchParams.get(key) === query.get(key));
}

const mailBurstBuckets = new Map<string, { timer: number; ids: Set<string>; card: string }>();

function clearMailBursts() {
  for (const bucket of mailBurstBuckets.values()) window.clearTimeout(bucket.timer);
  mailBurstBuckets.clear();
}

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
      if (bucket.ids.has(id)) return;
      bucket.ids.add(id);
      window.clearTimeout(bucket.timer);
      bucket.timer = window.setTimeout(() => mailBurstBuckets.delete(accountId), NOTIFICATION_INTERACTION_POLICY.aggregationWindowMs);
      if (bucket.ids.size > 1) {
        notify.show({
          id: bucket.card,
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
      mailBurstBuckets.set(accountId, { timer, ids, card: `mail-new:${accountId}:${id}` });
    }
  }
  notify.show({
    id: `mail-new:${accountId ?? ''}:${id}`,
    event: 'mailReceived',
    source: 'mail',
    tone: 'info',
    title,
    subtitle,
    preview: description,
    email,
    avatarSrc,
    href: path,
    linkLabel: subtitle ? `打开邮件线程：${subtitle}` : '打开邮件线程',
  });
}

function reportOnce(
  accountId: string,
  message: MailPreviewItem,
  latest: MutableRefObject<WorkspaceNotificationProfile>,
  signal: AbortSignal,
  usesPush: () => boolean,
  output: ReturnType<typeof createNotificationOutput>,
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
    if (!inApp) {
      const id = message.id;
      const fallback = () => output.defer('mail:' + accountId + ':' + id, () => {
        if (!canNotify(latest.current, accountId) || (path && notificationTargetOpen(path))) return;
        showMailCard({ id, accountId, path, allowPreview: false, ...mailNotificationContent({ mailNotificationPreview: false }) });
      });
      const { title, body } = mailNotificationContent(latest.current, message);
      const nativeTitle = systemMailTitle(title, latest.current.mailNotificationPreview === false ? undefined : message.senderEmail);
      return output.showSystem({ eventId: accountId + ':' + id, title: nativeTitle, body, path }, 'getrich-mail:' + id, fallback);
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

export function useWorkspaceNotifications(active: boolean, profile: WorkspaceNotificationProfile): void {
  const scopeKey = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const latest = useRef(profile);
  const refreshTransport = useRef<(() => void) | undefined>(undefined);
  const mailEnabled = profile.mailNotificationsEnabled !== false;
  const enabled =
    active && (mailEnabled || (usesAccountApi &&
      (profile.chatNotificationsEnabled !== false || profile.taskNotificationsEnabled !== false)));
  useLayoutEffect(() => {
    const previous = latest.current;
    latest.current = profile;
    const hidePreview = previous.mailNotificationPreview !== false && profile.mailNotificationPreview === false;
    const retireMail = !active || !mailEnabled || previous.mailNotificationScope !== profile.mailNotificationScope;
    if (hidePreview || retireMail) clearMailBursts();
    notify.dismissWhere(({ event, id }) => {
      if (id.startsWith('mail-health:disconnected:')) return retireMail || hidePreview;
      if (event === 'mailReceived' || event === 'mailOpened') {
        return hidePreview || retireMail || (event === 'mailOpened' && profile.mailOpenTrackingEnabled === false);
      }
      if (event === 'chatReceived') return !active || hidePreview || profile.chatNotificationsEnabled === false;
      if (event === 'taskReceived') return !active || hidePreview || profile.taskNotificationsEnabled === false;
      return false;
    });
    if (active && (previous.browserNotificationsEnabled !== profile.browserNotificationsEnabled ||
        previous.mailNotificationsEnabled !== profile.mailNotificationsEnabled ||
        previous.mailNotificationScope !== profile.mailNotificationScope)) refreshTransport.current?.();
  }, [profile, active, mailEnabled]);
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
    const output = createNotificationOutput(current, latest);
    const { surface, defer } = output;
    const baselines = new Map<string, PreviewWatermark>();
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let push = false;
    let stream: (() => void) | undefined;
    let stopWaiting: (() => void) | undefined;
    let waitingOn: NotificationClient | undefined;
    let legacy = !usesAccountApi;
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
    const onNotification = async (event: WorkspaceNotificationPayload, offered?: NotificationClient | 'fallback') => {
      if (!current()) return;
      const mail = event.kind === 'mail_new';
      const chat = event.kind === 'chat_message';
      const opened = event.mailNotice === 'opened';
      if (mail && opened) refreshMailTracking(scopeKey, event.sourceAccountId);
      const sendFailed = event.mailNotice === 'send_failed' ||
        (mail && event.mailNotice == null && event.path === mailSendFailedPath);
      const mutationFailed = event.mailNotice === 'mutation_failed';
      const disconnected = event.mailNotice === 'disconnected';
      const syncFailed = event.mailNotice === 'sync_failed';
      const unconfirmed = event.mailNotice === 'send_unconfirmed';
      const health = disconnected || syncFailed || unconfirmed || event.mailNotice === 'health' || event.path === '/app/settings/mail';
      const alert = sendFailed || mutationFailed || health;
      const allowed = () => {
        const p = latest.current;
        if (quietHoursActive(p)) return false;
        if (!mail) return chat ? p.chatNotificationsEnabled !== false : p.taskNotificationsEnabled !== false;
        if (opened && p.mailOpenTrackingEnabled === false) return false;
        return alert && event.sourceAccountId === 'system'
          ? p.mailNotificationsEnabled !== false : canNotify(p, event.sourceAccountId);
      };
      if (offered === 'fallback') {
        if (!isMailForeground()) return;
      } else if (offered) {
        const accept = offered === surface() && allowed() && (offered === 'foreground' || !opened);
        if (!await claimNotification(event.receipt, accept, signal)) return;
      } else {
        if (!isMailForeground()) return;
        if (!allowed()) { void acknowledgeForegroundMail(event.receipt); return; }
        const reserved = await reserveForegroundMail(event.id);
        if (reserved !== true) {
          if (reserved === false && current()) void acknowledgeForegroundMail(event.receipt);
          return;
        }
        if (!current() || !isMailForeground()) {
          void reserveForegroundMail(event.id, 'release');
          return;
        }
      }
      if (!current() || !allowed()) return;
      const job = event.id.replace(/^([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/, '$1-$2-$3-$4-$5');
      const cardId = sendFailed ? 'mail-outbox:' + job : mutationFailed ? 'mail-mutation:' + job :
        disconnected ? 'mail-health:disconnected:' + event.sourceAccountId :
        syncFailed ? 'mail-sync:' + event.sourceAccountId : unconfirmed ? 'mail-health:send:unconfirmed' :
        opened ? 'mail-opened:' + event.id : event.kind + ':' + event.id;
      const finishLegacy = async () => {
        if (offered) return;
        await reserveForegroundMail(event.id, 'commit');
        if (current()) void acknowledgeForegroundMail(event.receipt);
      };
      // Claim even if the local action already reported this job. Otherwise
      // the same failure would be offered to a second device.
      if ((sendFailed || mutationFailed) && offered !== 'fallback') {
        if (hasMailFeedback(cardId, scopeKey)) return finishLegacy();
        markMailFeedback(cardId, scopeKey);
      }
      if (alert && !sendFailed && !mutationFailed && notify.has(cardId, syncFailed ? 'syncFailed' : undefined)) {
        return finishLegacy();
      }
      const path = unconfirmed ? mailSendFailedPath : resolveNotificationPath(event);
      const preview = offered !== 'fallback' && latest.current.mailNotificationPreview !== false && !event.previewRedacted;
      const summary = recoveredMailSummaryContent(event);
      // Preferences can change while a previously eligible offer is in flight.
      const useServerText = preview || (alert && event.previewRedacted);
      const title = summary?.title ?? (useServerText ? event.title : opened ? '邮件有打开记录'
        : sendFailed ? '邮件未发送' : mutationFailed ? '邮件操作未全部完成'
        : unconfirmed ? '发件核对尚未完成' : health ? '邮件服务需要处理'
        : chat ? '收到新私信' : mail ? '收到新邮件' : '任务提醒');
      const subtitle = preview && !summary ? event.subtitle || undefined : undefined;
      const description = summary?.description ?? (useServerText ? event.description :
        opened || sendFailed || unconfirmed ? '请到「已发送」查看。' : health ? '请到邮箱设置查看。' :
        mutationFailed ? '请刷新邮件并核对实际状态。' : chat ? '您有一条新私信。' :
        mail ? '您有一封新邮件。' : '您有一条新的任务提醒。');
      const email = preview && mail && !alert && !opened ? event.senderEmail ?? undefined : undefined;
      if (offered !== 'fallback' && mail && !alert && !opened) {
        invalidateAccountMail(event.sourceAccountId,
          event.target.type === 'mail_thread' && isMailThreadId(event.target.threadId) ? [event.target.threadId] : []);
      } else if (offered !== 'fallback' && chat) invalidateChatNotification(event.target);
      else if (offered !== 'fallback' && !mail) invalidateTaskQueries();

      // Focus may change during the claim. Use the live surface, keeping
      // tracking notices in-app and never releasing a successful claim.
      if (offered && !isMailForeground()) {
        const redacted = { ...event, receipt: '', recipient: '', senderEmail: null, subtitle: null, previewRedacted: false,
          title: summary?.title ?? '', description: summary?.description ?? '' };
        let failed = false;
        const fallback = () => {
          if (failed || !current()) return;
          failed = true;
          const lifetime = opened ? Math.min(45_000, Date.parse(redacted.createdAt) + 45_000 - Date.now()) : undefined;
          defer(cardId, () => { void onNotification(redacted, 'fallback'); }, lifetime);
        };
        if (opened) return fallback();
        const kind = mail ? 'mail' : chat ? 'chat' : 'task';
        return output.showSystem({
          eventId: event.id, title: systemMailTitle(title, email),
          body: [subtitle, description].filter(Boolean).join('\n'), path,
        }, kind + ':' + event.id, fallback);
      }

      const viewingTarget = !alert && !summary && !opened && notificationTargetOpen(path);
      if (!viewingTarget) {
        if (mail && !alert && !opened && !summary) {
          const avatarSrc = email ? appQueryClient.getQueryData<string | null>(
            queryKeys.mail.contactPicture(event.sourceAccountId, email, scopeKey)) ?? undefined : undefined;
          showMailCard({ id: event.id, accountId: event.sourceAccountId, title, subtitle, description,
            email, avatarSrc, path, allowPreview: preview });
        } else {
          notify.show({
            id: cardId, placement: 'corner',
            event: sendFailed || unconfirmed ? 'mailSendFailed' : disconnected ? 'authorizationExpired'
              : mutationFailed || syncFailed ? 'syncFailed' : health ? 'systemCriticalError'
              : opened ? 'mailOpened' : summary ? 'syncCompleted' : chat ? 'chatReceived' : 'taskReceived',
            ...(disconnected || unconfirmed ? { duration: Infinity } : {}),
            source: health ? 'system' : chat ? 'chat' : mail ? 'mail' : 'system',
            tone: unconfirmed ? 'warning' : alert ? 'error' : 'info', title, subtitle, description,
            channel: preview ? event.channel ?? undefined : undefined,
            initials: chat && preview ? [...title][0] : undefined,
            href: path,
            linkLabel: sendFailed || opened || unconfirmed ? '查看已发送' : health ? '查看健康摘要' :
              chat ? '打开会话' : !mail ? '打开任务详情' : summary ? '打开收件箱' : '打开邮件线程',
          });
        }
        if (!opened && latest.current.mailNotificationSound === true) playNotificationSound();
      }
      return finishLegacy();
    };
    let suspended = false;
    function suspend() {
      suspended = true;
      generation++;
      stopWaiting?.();
      stopWaiting = undefined;
      waitingOn = undefined;
      stream?.();
      stream = undefined;
      focusLock?.abort();
      focusLock = undefined;
      clearTimeout(timer);
    }
    function resume() {
      suspended = false;
      void reconcile();
    }
    async function reconcile(): Promise<void> {
      if (suspended || !current()) return;
      const version = ++generation;
      if (isMailForeground()) {
        output.flush();
      } else {
        stream?.();
        stream = undefined;
      }
      if (!legacy) {
        const selected = surface();
        if (waitingOn !== selected) {
          stopWaiting?.();
          waitingOn = selected;
          stopWaiting = selected && waitForNotifications(selected, onNotification, () => {
            if (!current()) return;
            legacy = true;
            stream?.();
            stream = undefined;
            void reconcile();
          });
        }
      } else {
        updateLock();
        const next = latest.current.browserNotificationsEnabled === true && (await activeMailPush());
        if (!current() || version !== generation) return;
        if (push !== next) baselines.clear();
        push = next;
        if (latest.current.mailNotificationsEnabled !== false && !push) void poll();
      }
      if (usesWebAccountApi && isMailForeground()) {
        stream ??= watchForegroundNotifications(onMail, onNotification, signal, (open) => {
          setChatTransportHealth(scopeKey, open);
          if (open) requestChatSync();
        }, requestChatSync, !legacy);
      }
    }
    async function poll(): Promise<void> {
      if (suspended || pending || !current() || push || latest.current.mailNotificationsEnabled === false) return;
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
            const { messages } = await readMailNotificationPreview(id, signal);
            if (!current()) return;
            const { watermark, fresh } = advanceNotificationPreview(baselines.get(id), messages);
            baselines.set(id, watermark);
            if (fresh.length) invalidateAccountMail(id, fresh.flatMap((message) => message.threadId ? [message.threadId] : []));
            for (const message of fresh) {
              await reportOnce(id, message, latest, signal, usesPush, output);
            }
          }),
        );
      } catch {
        // Retry at the normal interval; no mail is inferred from a failed request.
      } finally {
        pending = false;
        if (!suspended && !signal.aborted) timer = setTimeout(poll, interval);
      }
    }
    const events = ['focus', 'blur', 'online', mailPushChange] as const;
    for (const event of events) window.addEventListener(event, reconcile);
    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', resume);
    document.addEventListener('freeze', suspend);
    document.addEventListener('resume', resume);
    // Reconfigure the next wait without aborting a claim already sent to the
    // server. Its result will be checked against the latest preferences.
    refreshTransport.current = () => { void reconcile(); };
    void reconcile();
    return () => {
      refreshTransport.current = undefined;
      controller.abort();
      clearMailBursts();
      output.dispose();
      suspend();
      for (const event of events) window.removeEventListener(event, reconcile);
      document.removeEventListener('visibilitychange', reconcile);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('freeze', suspend);
      document.removeEventListener('resume', resume);
    };
  }, [enabled, scopeKey]);
}
