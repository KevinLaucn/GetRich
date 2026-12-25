import { useEffect, useSyncExternalStore } from 'react';
import { KeyRound, AlertTriangle } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { workspaceSettingsPath } from '@/config/page-paths';
import {
  integrationRefreshInterval,
  integrationStatuses,
  type IntegrationStatusEntry,
} from '@/services/integrations/connection-state';
import { canUseMailEndpoint, readMailAccounts } from '@/services/integrations/mail';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope, readSessionAuxiliaryStorage, subscribeCacheScope, writeSessionAuxiliaryStorage } from '@/lib/query-client';

const INTEGRATION_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * 复用全局右下角通知组件（WorkspaceNotification）弹出集成授权过期或连接失败提醒，
 * 同服务同状态默认每 5 分钟最多弹出一次。
 */
interface NotifyIntegrationHealthAlertOptions {
  id: string;
  name: string;
  status: string;
  detail?: string;
  href?: string;
  canEmit: (key: string) => boolean;
}

function notifyIntegrationHealthAlert({
  id,
  name,
  status,
  detail,
  href,
  canEmit,
}: NotifyIntegrationHealthAlertOptions): boolean {
  if (status !== 'auth_expired' && status !== 'error') return false;
  if (!canEmit(`${id}:${status}`)) return false;

  const isExpired = status === 'auth_expired';
  const Icon = isExpired ? KeyRound : AlertTriangle;

  notify.show({
    id: `integration-alert:${id}`,
    event: isExpired ? 'authorizationExpired' : 'connectionLost',
    source: 'system',
    tone: isExpired ? 'warning' : 'error',
    title: isExpired ? `${name} 授权已过期` : `${name} 连接失败`,
    subtitle: isExpired ? '需要重新授权' : '连接异常',
    description: detail || (isExpired ? '请查看授权状态' : '请查看连接详情'),
    href: href || workspaceSettingsPath('connections'),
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
}

export function useIntegrationHealthAlerts({
  active,
  isSuperAdmin,
  accountEmail,
}: UseIntegrationHealthAlertsOptions) {
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  useEffect(() => {
    if (!active) return undefined;
    const scope = getActiveCacheScopeKey();
    if (!scope) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const generation = getCacheSessionGeneration();
    const current = () => !signal.aborted && memoryScope === getMemoryCacheScope();
    // Storage may be blocked; this in-memory fallback belongs only to this
    // effect's authenticated scope/generation.
    const recentAlerts = new Map<string, number>();
    const canEmit = (key: string) => {
      if (!current()) return false;
      const now = Date.now();
      const stored = Number(readSessionAuxiliaryStorage('integrationAlert', scope, key) ?? 0);
      const previous = Math.max(recentAlerts.get(key) ?? 0, Number.isFinite(stored) && stored <= now ? stored : 0);
      if (now - previous < INTEGRATION_ALERT_COOLDOWN_MS) return false;
      recentAlerts.set(key, now);
      writeSessionAuxiliaryStorage('integrationAlert', scope, key, String(now), generation);
      return true;
    };
    let timer: number | undefined;
    let pending = false;
    let lastCheckedAt = -Infinity;

    function reportSnapshot() {
      if (!current()) return;
      const { zernio, frankfurter } = integrationStatuses.getSnapshot();
      const entries: Array<
        [string, string, IntegrationStatusEntry<unknown> | null | undefined]
      > = [
        ['zernio', 'Zernio', isSuperAdmin ? zernio : null],
        ['frankfurter', 'Frankfurter', frankfurter],
      ];
      for (const [id, name, entry] of entries) {
        if (!entry || entry.pending || entry.error) continue;
        if (entry.status !== 'auth_expired' && entry.status !== 'error') {
          notify.dismiss(`integration-alert:${id}`);
          continue;
        }
        const data = entry.data as { reconnectCount?: number } | null | undefined;
        const reconnectCount =
          data && typeof data.reconnectCount === 'number' ? data.reconnectCount : 0;
        notifyIntegrationHealthAlert({
          id, name, status: entry.status, canEmit,
          detail: reconnectCount > 0 ? `${reconnectCount} 个社媒账号需重新授权` : undefined,
        });
      }
    }
    const unsubscribe = integrationStatuses.subscribe(reportSnapshot);

    async function check() {
      if (!current() || pending || document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheckedAt < integrationRefreshInterval) return;
      pending = true;
      lastCheckedAt = Date.now();
      try {
        const probes: Array<Promise<unknown>> = [integrationStatuses.refresh('frankfurter')];
        if (isSuperAdmin) probes.push(integrationStatuses.refresh('zernio'));
        if (canUseMailEndpoint()) probes.push(readMailAccounts(signal).then(({ accounts }) => {
          if (!current()) return;
          const invalid = (accounts ?? []).filter((account) => {
            const accountExtra = account as { authStatus?: string | null; grantStatus?: string | null; status?: string | null };
            const rawStatus = String(accountExtra.authStatus ?? accountExtra.grantStatus ?? accountExtra.status ?? '').toLowerCase();
            return mailInvalidStatuses.has(rawStatus);
          });
          if (invalid.length === 0) {
            notify.dismiss('integration-alert:mail:summary');
            return;
          }
          if (invalid.length === 1) {
            const account = invalid[0];
            const accountExtra = account as { authStatus?: string | null; grantStatus?: string | null; status?: string | null };
            const rawStatus = String(accountExtra.authStatus ?? accountExtra.grantStatus ?? accountExtra.status ?? '').toLowerCase();
            notifyIntegrationHealthAlert({
              id: 'mail:summary',
              name: account.email ? `邮箱 ${account.email}` : '邮箱账户',
              status: rawStatus === 'error' ? 'error' : 'auth_expired',
              href: workspaceSettingsPath('mail'),
              canEmit,
            });
          } else {
            notifyIntegrationHealthAlert({
              id: 'mail:summary',
              name: `${invalid.length} 个邮箱`,
              status: 'auth_expired',
              detail: `${invalid.length} 个邮箱需要重新授权`,
              href: workspaceSettingsPath('mail'),
              canEmit,
            });
          }
        }));
        await Promise.allSettled(probes);
      } finally {
        pending = false;
      }
    }
    const start = window.setTimeout(() => {
      void check();
      timer = window.setInterval(() => void check(), integrationRefreshInterval);
    }, 2000);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearTimeout(start);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      unsubscribe();
      controller.abort();
    };
  }, [active, isSuperAdmin, accountEmail, memoryScope]);
}
