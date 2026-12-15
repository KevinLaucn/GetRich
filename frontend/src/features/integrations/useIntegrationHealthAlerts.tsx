import { useEffect } from 'react';
import { AlertTriangle, KeyRound } from 'lucide-react';
import { showWorkspaceNotification } from '@/components/common/WorkspaceNotification';
import { workspaceSettingsPath } from '@/config/page-paths';
import {
  integrationRefreshInterval,
  integrationStatuses,
  type IntegrationStatusEntry,
} from '@/services/integrations/connection-state';
import { canUseLocalNylasEndpoint, readNylasMailAccounts } from '@/services/integrations/nylas';

const INTEGRATION_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const INTEGRATION_ALERT_STORAGE_PREFIX = 'getrich-integration-alert:';
const recentIntegrationAlerts = new Map<string, number>();

function canEmitIntegrationAlert(alertKey: string, now = Date.now()): boolean {
  const memoryTs = recentIntegrationAlerts.get(alertKey) ?? 0;
  if (now - memoryTs < INTEGRATION_ALERT_COOLDOWN_MS) return false;
  try {
    const storedTs = Number(localStorage.getItem(INTEGRATION_ALERT_STORAGE_PREFIX + alertKey) ?? 0);
    if (Number.isFinite(storedTs) && now - storedTs < INTEGRATION_ALERT_COOLDOWN_MS) {
      recentIntegrationAlerts.set(alertKey, storedTs);
      return false;
    }
    localStorage.setItem(INTEGRATION_ALERT_STORAGE_PREFIX + alertKey, String(now));
  } catch {
    /* Fall back to in-memory cooldown when storage is unavailable. */
  }
  recentIntegrationAlerts.set(alertKey, now);
  return true;
}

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
  accountEmail: string;
}

function notifyIntegrationHealthAlert({
  id,
  name,
  status,
  detail,
  href,
  accountEmail,
}: NotifyIntegrationHealthAlertOptions): boolean {
  if (status !== 'auth_expired' && status !== 'error') return false;
  const alertKey = `${accountEmail}:${id}:${status}`;
  if (!canEmitIntegrationAlert(alertKey)) return false;

  const isExpired = status === 'auth_expired';
  const Icon = isExpired ? KeyRound : AlertTriangle;

  showWorkspaceNotification({
    id: `integration-alert:${id}`,
    title: isExpired ? `${name} 授权已过期` : `${name} 连接失败`,
    subtitle: isExpired ? '需要重新授权' : '连接异常',
    description: detail || (isExpired ? '请查看授权状态' : '请查看连接详情'),
    href: href || workspaceSettingsPath('connections'),
    linkLabel: `前往查看 ${name} 连接状态`,
    duration: 8000,
    icon: (
      <div
        className={`flex size-9 items-center justify-center rounded-lg ${
          isExpired
            ? 'bg-warning/15 text-warning-foreground'
            : 'bg-destructive/15 text-destructive-foreground'
        }`}
      >
        <Icon className="size-4.5" aria-hidden="true" />
      </div>
    ),
  });
  return true;
}

const mailInvalidStatuses = new Set(['invalid', 'expired', 'reauthorize', 'revoked', 'error']);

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
  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let pending = false;
    let lastCheckedAt = -Infinity;

    function reportSnapshot() {
      const { zernio, frankfurter } = integrationStatuses.getSnapshot();
      const entries: Array<
        [string, string, IntegrationStatusEntry<unknown> | null | undefined]
      > = [
        ['zernio', 'Zernio', isSuperAdmin ? zernio : null],
        ['frankfurter', 'Frankfurter', frankfurter],
      ];
      for (const [id, name, entry] of entries) {
        if (!entry || entry.pending || entry.error) continue;
        const data = entry.data as { reconnectCount?: number } | null | undefined;
        const reconnectCount =
          data && typeof data.reconnectCount === 'number' ? data.reconnectCount : 0;
        notifyIntegrationHealthAlert({
          id, name, status: entry.status, accountEmail,
          detail: reconnectCount > 0 ? `${reconnectCount} 个社媒账号需重新授权` : undefined,
        });
      }
    }
    const unsubscribe = integrationStatuses.subscribe(reportSnapshot);

    async function check() {
      if (signal.aborted || pending || document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheckedAt < integrationRefreshInterval) return;
      pending = true;
      lastCheckedAt = Date.now();
      try {
        const probes: Array<Promise<unknown>> = [integrationStatuses.refresh('frankfurter')];
        if (isSuperAdmin) probes.push(integrationStatuses.refresh('zernio'));
        if (canUseLocalNylasEndpoint()) probes.push(readNylasMailAccounts(signal).then(({ accounts }) => {
          if (signal.aborted) return;
          for (const account of accounts ?? []) {
            const accountExtra = account as { grantStatus?: string | null; status?: string | null };
            const rawStatus = String(accountExtra.grantStatus ?? accountExtra.status ?? '').toLowerCase();
            if (mailInvalidStatuses.has(rawStatus)) notifyIntegrationHealthAlert({
              id: `mail:${account.id}`,
              name: account.email ? `邮箱 ${account.email}` : '邮箱账户',
              status: rawStatus === 'error' ? 'error' : 'auth_expired',
              href: workspaceSettingsPath('mail'),
              accountEmail,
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
  }, [active, isSuperAdmin, accountEmail]);
}
