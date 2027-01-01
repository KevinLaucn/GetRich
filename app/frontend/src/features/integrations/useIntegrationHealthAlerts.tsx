import { useEffect, useRef, useSyncExternalStore } from 'react';
import { KeyRound, AlertTriangle } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { workspaceSettingsPath } from '@/config/page-paths';
import { integrationProviders, showZernioSettings } from '@/config/integrations';
import { quietHoursActive, type NotificationQuietPreferences } from '@/services/notification-preferences';
import {
  integrationRefreshInterval,
  integrationStatuses,
  type IntegrationStatusEntry,
} from '@/services/integrations/connection-state';
import { canUseMailEndpoint, readMailAccounts } from '@/services/integrations/mail';
import { fetchChatConnections } from '@/services/chat';
import { fetchThreadsConfig } from '@/services/integrations/threads';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, readSessionAuxiliaryStorage, subscribeCacheScope, writeSessionAuxiliaryStorage } from '@/lib/query-client';

const INTEGRATION_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const notificationId = (id: string) => id.startsWith('mail-health:') ? id : `integration-alert:${id}`;

interface NotifyIntegrationHealthAlertOptions {
  id: string;
  name: string;
  status: string;
  reason?: string;
  detail?: string;
  href?: string;
  canEmit: (id: string, reason: string) => boolean;
}

function notifyIntegrationHealthAlert({
  id,
  name,
  status,
  reason,
  detail,
  href,
  canEmit,
}: NotifyIntegrationHealthAlertOptions): boolean {
  if (status !== 'auth_expired' && status !== 'error') return false;
  if (!canEmit(id, reason || status)) return false;

  const isExpired = status === 'auth_expired';
  const Icon = isExpired ? KeyRound : AlertTriangle;

  notify.show({
    id: notificationId(id),
    event: isExpired ? 'authorizationExpired' : 'connectionLost',
    source: 'system',
    tone: isExpired ? 'warning' : 'error',
    title: reason === 'billing_required' ? `${name} 需要处理账单` :
      reason === 'insufficient_access' ? `${name} 权限不足` :
      isExpired ? `${name} 需要重新授权` : `${name} 连接失败`,
    description: detail || (isExpired ? '请查看授权状态' : '请查看连接详情'),
    href: href || workspaceSettingsPath(id === 'zernio' && !showZernioSettings ? 'chat' : 'connections'),
    linkLabel: `前往查看 ${name} 连接状态`,
    icon: <Icon aria-hidden="true" />,
  });
  return true;
}

const mailInvalidStatuses = new Set(['invalid', 'expired', 'reauthorize', 'reauth_required', 'revoked', 'error']);

export interface UseIntegrationHealthAlertsOptions {
  active: boolean;
  isSuperAdmin: boolean;
  accountEmail: string;
  preferences?: Partial<NotificationQuietPreferences> & {
    mailNotificationPreview?: boolean;
    mailNotificationsEnabled?: boolean;
    mailNotificationScope?: string;
  };
}

export function useIntegrationHealthAlerts({
  active,
  isSuperAdmin,
  accountEmail,
  preferences,
}: UseIntegrationHealthAlertsOptions) {
  const latest = useRef(preferences);
  latest.current = preferences;
  const showMailAddresses = preferences?.mailNotificationPreview !== false;
  const mailEnabled = preferences?.mailNotificationsEnabled !== false;
  const mailbox = preferences?.mailNotificationScope || 'all';
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  useEffect(() => {
    if (!active) return undefined;
    const scope = getActiveCacheScopeKey();
    if (!scope) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const generation = getCacheSessionGeneration();
    const current = () => !signal.aborted && memoryScope === getMemoryCacheScope();
    let timer: number | undefined;
    let pending = false;
    let lastCheckedAt = -Infinity;
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
    const activeFailures = new Map<string, { key: string; emitted: boolean }>();
    const transientFailures = new Map<string, { checkedAt: number; count: number }>();
    // Several subscribers can publish the same cached snapshot. Require two
    // distinct failed reads before reporting a temporary outage.
    const repeated = (id: string, checkedAt: number | undefined) => {
      if (checkedAt === undefined || !navigator.onLine) return false;
      const previous = transientFailures.get(id);
      if (previous?.checkedAt === checkedAt) return previous.count >= 2;
      const count = (previous?.count ?? 0) + 1;
      transientFailures.set(id, { count, checkedAt });
      return count >= 2;
    };
    const recover = (id: string) => {
      const failure = activeFailures.get(id);
      if (!failure) return;
      if (failure.emitted) notify.dismiss(notificationId(id));
      activeFailures.delete(id);
      writeSessionAuxiliaryStorage('integrationAlert', scope, failure.key, '0', generation);
    };
    const canEmit = (id: string, reason: string) => {
      if (!current() || !foreground() || quietHoursActive(latest.current ?? {})) return false;
      const key = `${id}:${reason}`;
      const previous = activeFailures.get(id);
      if (previous?.key === key && previous.emitted) return false;
      if (previous?.key !== key) recover(id);
      const now = Date.now();
      const stored = Number(readSessionAuxiliaryStorage('integrationAlert', scope, key) ?? 0);
      // A cooldown inherited from another page is not an active toast here.
      // Recheck it on the next poll, or clear it if the service has recovered.
      if (stored > 0 && stored <= now && now - stored < INTEGRATION_ALERT_COOLDOWN_MS) {
        activeFailures.set(id, { key, emitted: false });
        return false;
      }
      activeFailures.set(id, { key, emitted: true });
      writeSessionAuxiliaryStorage('integrationAlert', scope, key, String(now), generation);
      return true;
    };

    function reportSnapshot() {
      if (!current()) return;
      const { zernio, frankfurter, lifecycle } = integrationStatuses.getSnapshot();
      const entries: Array<
        [string, string, IntegrationStatusEntry<unknown> | null | undefined]
      > = [
        ['zernio', showZernioSettings ? 'Zernio' : '其他社媒连接', isSuperAdmin ? zernio : null],
        ['frankfurter', 'Frankfurter', frankfurter],
      ];
      for (const [id, name, entry] of entries) {
        if (!entry || entry.pending) continue;
        const data = entry.data as { reconnectCount?: number; state?: string } | null | undefined;
        const unavailable = id === 'zernio' && ['rate_limited', 'unavailable'].includes(data?.state ?? '');
        if (entry.error || unavailable) {
          if (entry.error && (!data || ['not_connected', 'disabled', 'unverified'].includes(entry.status))) continue;
          if (repeated(id, entry.checkedAt) && !activeFailures.get(id)?.emitted) {
            notifyIntegrationHealthAlert({
              id, name, status: 'error', reason: 'unavailable', canEmit,
              detail: data?.state === 'rate_limited' ? '服务持续限流，请稍后再试。' : '连续两次无法核对服务状态，请检查连接。',
            });
          }
          continue;
        }
        transientFailures.delete(id);
        if (entry.status !== 'auth_expired' && entry.status !== 'error') {
          if (entry.status !== 'unverified') recover(id);
          continue;
        }
        const reconnectCount =
          data && typeof data.reconnectCount === 'number' ? data.reconnectCount : 0;
        notifyIntegrationHealthAlert({
          id, name, status: entry.status, canEmit, reason: data?.state,
          detail: data?.state === 'insufficient_access' ? '请检查已授予的访问权限。' :
            data?.state === 'billing_required' ? '请检查订阅与付款状态。' :
            reconnectCount > 0 ? `${reconnectCount} 个社媒账号需重新授权` : undefined,
        });
      }
      if (isSuperAdmin && !lifecycle?.pending && !lifecycle?.error) {
        for (const item of lifecycle?.data?.integrations ?? []) {
          const id = item.providerId;
          if (['gmail', 'frankfurter', 'zernio'].includes(id)) continue;
          const provider = integrationProviders.find(entry => entry.id === id);
          if (!provider) continue;
          if (!item.configured || !item.enabled || item.health === 'healthy') recover(id);
          else notifyIntegrationHealthAlert({ id, name: provider.name, status: item.health, canEmit });
        }
      }
    }
    const unsubscribe = integrationStatuses.subscribe(reportSnapshot);

    // These providers are absent from the integration lifecycle list. Read
    // existing server-side state only, without triggering a provider test.
    async function checkChannels() {
      const href = workspaceSettingsPath('chat');
      const directory = await fetchChatConnections(signal).catch(() => null);
      if (!current()) return;
      if (!foreground()) { lastCheckedAt = -Infinity; return; }
      if (directory) {
        for (const [provider, channel, name] of [
          ['meta', 'facebook', 'Facebook'], ['meta', 'instagram', 'Instagram'],
          ['meta', 'whatsapp', 'WhatsApp'], ['wechat_ilink', 'wechat', '微信'],
        ] as const) {
          const rows = directory.connections.filter(c => c.provider === provider && c.channel === channel);
          // Meta reports projection failures per channel. Keep confirmed states for the other channels.
          const partial = directory.unavailableProviders?.includes(provider);
          if (partial && (provider !== 'meta' || !rows.length)) continue;
          const id = provider + '-' + channel;
          const issues = rows.filter(c => c.enabled && c.connectionState !== 'disabled' && c.authorizationState !== 'unconfigured' &&
            !(partial && c.authorizationState === 'unavailable') &&
            (c.authorizationState !== 'authorized' || c.connectionState === 'disconnected'));
          if (!issues.length) {
            if (!partial || !rows.some(c => c.enabled && c.authorizationState === 'unavailable')) recover(id);
            continue;
          }
          const reason = issues.some(c => c.authorizationState === 'insufficient_permissions')
            ? 'insufficient_access' : issues.some(c => c.authorizationState === 'expired') ? 'expired' : 'disconnected';
          notifyIntegrationHealthAlert({
            id, name, reason, status: reason === 'expired' ? 'auth_expired' : 'error',
            detail: `${issues.length} 个账号连接异常，请在聊天渠道中检查。`, href, canEmit,
          });
        }
      }
      const threads = await fetchThreadsConfig(signal).catch(() => null);
      if (!current()) return;
      if (!foreground()) { lastCheckedAt = -Infinity; return; }
      if (!threads) return;
      if (threads.enabled && threads.needsReauthorization) {
        notifyIntegrationHealthAlert({ id: 'threads', name: 'Threads', status: 'auth_expired', href, canEmit });
      } else recover('threads');
    }

    async function check() {
      if (!current() || pending || !foreground()) return;
      if (Date.now() - lastCheckedAt < integrationRefreshInterval) return;
      pending = true;
      lastCheckedAt = Date.now();
      try {
        const probes: Array<Promise<unknown>> = [integrationStatuses.refresh('frankfurter')];
        if (isSuperAdmin) probes.push(integrationStatuses.refresh('zernio'), integrationStatuses.refresh('lifecycle'));
        if (mailEnabled && canUseMailEndpoint()) probes.push(readMailAccounts(signal).then(({ accounts }) => {
          if (!current()) return;
          // Mail is read separately from the integration status store. A
          // response arriving after blur must be checked again on focus.
          if (!foreground()) lastCheckedAt = -Infinity;
          const failed = new Set<string>();
          for (const account of accounts) {
            if (mailbox !== 'all' && account.id !== mailbox) continue;
            const reason = (account.authStatus ?? '').toLowerCase();
            if (!mailInvalidStatuses.has(reason)) continue;
            const id = 'mail-health:disconnected:' + account.id;
            failed.add(id);
            notifyIntegrationHealthAlert({
              id, reason,
              name: account.email && showMailAddresses && latest.current?.mailNotificationPreview !== false
                ? '邮箱 ' + account.email : '邮箱账户',
              status: reason === 'error' ? 'error' : 'auth_expired',
              href: workspaceSettingsPath('mail'),
              canEmit,
            });
          }
          for (const id of activeFailures.keys()) {
            if (id.startsWith('mail-health:') && !failed.has(id)) recover(id);
          }
        }));
        await Promise.allSettled(probes);
        reportSnapshot();
        if (isSuperAdmin && current() && foreground()) await checkChannels();
      } finally {
        pending = false;
      }
    }
    const start = window.setTimeout(() => {
      void check();
      timer = window.setInterval(() => void check(), integrationRefreshInterval);
    }, 2000);
    const resume = () => {
      if (!foreground()) return;
      reportSnapshot();
      void check();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    return () => {
      window.clearTimeout(start);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      unsubscribe();
      // Retire messages carrying the previous role or preview permission.
      if (current()) for (const id of activeFailures.keys()) recover(id);
      controller.abort();
    };
  }, [active, isSuperAdmin, accountEmail, memoryScope, showMailAddresses, mailEnabled, mailbox]);
}
