import { useCallback, useEffect, useState } from 'react';
import { Activity, Bug, RefreshCw } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Badge } from '@/components/reui/badge';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';
import { Button } from '@/components/ui/button';
import { navigateTo } from '@/lib/browser-navigation';
import { formatCompactDateTime } from '@/lib/datetime';
import { appQueryClient } from '@/lib/query-client';
import {
  canUseMailEndpoint,
  readMailHealthSummary,
  resyncMail,
} from '@/services/integrations/mail';
import type { MailHealthSummaryResponse } from '@/services/http-client';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { settingsSectionPath } from '../settings-sections';

export interface DebugSettingsProps {
  live: boolean;
  isSuperAdmin: boolean;
}

interface MailBrowserCacheSnapshot {
  listEntries: number;
  listHits: number;
  threadEntries: number;
  threadHits: number;
  fetching: number;
  errors: number;
  latestUpdatedAt: number | null;
}

function readMailBrowserCacheSnapshot(): MailBrowserCacheSnapshot {
  const queries = appQueryClient.getQueryCache().getAll();
  let listEntries = 0;
  let listHits = 0;
  let threadEntries = 0;
  let threadHits = 0;
  let fetching = 0;
  let errors = 0;
  let latestUpdatedAt: number | null = null;

  for (const query of queries) {
    const key = query.queryKey;
    if (!Array.isArray(key) || key[0] !== 'mail') continue;
    const domain = key[2];
    const isList = domain === 'inbox' || domain === 'list';
    const isThread = domain === 'thread';
    if (!isList && !isThread) continue;

    const { status, fetchStatus, dataUpdatedAt, data } = query.state;
    const hasData = status === 'success' && data !== undefined;
    if (isList) {
      listEntries += 1;
      if (hasData) listHits += 1;
    } else if (isThread) {
      threadEntries += 1;
      if (hasData) threadHits += 1;
    }
    if (fetchStatus === 'fetching') fetching += 1;
    if (status === 'error') errors += 1;
    if (dataUpdatedAt > 0 && (latestUpdatedAt === null || dataUpdatedAt > latestUpdatedAt)) {
      latestUpdatedAt = dataUpdatedAt;
    }
  }

  return {
    listEntries,
    listHits,
    threadEntries,
    threadHits,
    fetching,
    errors,
    latestUpdatedAt,
  };
}

function formatSnapshotAge(updatedAt: number | null): string {
  if (!updatedAt) return '暂无快照';
  const seconds = Math.max(0, Math.floor((Date.now() - updatedAt) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时前`;
}

function formatHealthTime(value?: string | null): string {
  return value ? formatCompactDateTime(value) || value : '暂无';
}

const webhookFailureStatusLabel: Record<string, string> = {
  pending: '待处理',
  retrying: '重试中',
  exhausted: '已结束',
};

export function DebugSettings({ live, isSuperAdmin }: DebugSettingsProps) {
  const canInspectServer = live && isSuperAdmin && canUseMailEndpoint();
  const [healthSummary, setHealthSummary] = useState<MailHealthSummaryResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState('');
  const [resyncingAccountId, setResyncingAccountId] = useState<string | null>(null);
  const [cacheSnapshot, setCacheSnapshot] = useState<MailBrowserCacheSnapshot>(() =>
    readMailBrowserCacheSnapshot(),
  );

  const refreshCacheSnapshot = useCallback(() => {
    setCacheSnapshot(readMailBrowserCacheSnapshot());
  }, []);

  const loadHealthSummary = useCallback(
    async (signal?: AbortSignal) => {
      refreshCacheSnapshot();
      if (!canInspectServer) return;
      setHealthLoading(true);
      setHealthError('');
      try {
        const data = await readMailHealthSummary(signal);
        if (!signal?.aborted) setHealthSummary(data);
      } catch (err) {
        if (!signal?.aborted) {
          const code =
            typeof err === 'object' && err !== null && 'code' in err
              ? String((err as { code?: unknown }).code)
              : '';
          setHealthError(
            code === 'not_found'
              ? '当前连接的后端服务暂未包含邮件健康摘要接口（需更新后端镜像）。'
              : err instanceof Error && err.message
                ? err.message
                : '暂时无法读取邮件健康摘要',
          );
        }
      } finally {
        if (!signal?.aborted) setHealthLoading(false);
      }
    },
    [canInspectServer, refreshCacheSnapshot],
  );

  useEffect(() => {
    if (!canInspectServer) {
      refreshCacheSnapshot();
      return;
    }
    const controller = new AbortController();
    void loadHealthSummary(controller.signal);
    return () => controller.abort();
  }, [canInspectServer, loadHealthSummary, refreshCacheSnapshot]);

  const notifications = healthSummary?.notifications;
  const webhookRecentFailures = healthSummary?.webhookRecentFailures ?? [];
  const missingPushSubscription = Boolean(
    notifications &&
      notifications.processedWithoutDelivery7d > 0 &&
      notifications.activeSubscriptions === 0,
  );

  return (
    <div className="space-y-6">
      <SettingsGroup id="debug-mail" title="邮件" icon={Activity}>
        <SettingsRow
          title="服务运行状态"
          description={
            !live
              ? '当前处于示例数据模式，仅展示浏览器本地邮件缓存状态。'
              : !isSuperAdmin
                ? '仅管理员可查看服务端邮件调试状态，当前仅展示浏览器缓存状态。'
                : healthSummary?.windowDescription || '服务端同步、Webhook 队列、发件对账与通知投递'
          }
          loading={canInspectServer && healthLoading && !healthSummary}
        >
          <div className="flex items-center gap-2">
            {canInspectServer && healthSummary && (
              <Badge
                variant={
                  healthSummary.overallStatus === 'error'
                    ? 'destructive'
                    : healthSummary.overallStatus === 'degraded'
                      ? 'secondary'
                      : 'outline'
                }
              >
                {healthSummary.overallStatus === 'error'
                  ? '存在异常'
                  : healthSummary.overallStatus === 'degraded'
                    ? '存在降级'
                    : '运行正常'}
              </Badge>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={healthLoading}
              onClick={() => void loadHealthSummary()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </div>
        </SettingsRow>

        {healthError && (
          <div className="px-4 py-2.5">
            <p role="alert" className="text-sm text-destructive">
              {healthError}
            </p>
          </div>
        )}

        {canInspectServer && healthSummary && (
          <>
            <SettingsRow
              title="Webhook 队列"
              description={`最近接收：${formatHealthTime(healthSummary.latestWebhookReceivedAt)} · 最近完成：${formatHealthTime(healthSummary.latestWebhookFinishedAt)}`}
            >
              <span className="text-sm text-muted-foreground tabular-nums">
                积压 {healthSummary.webhookPending}
                {healthSummary.webhookRetrying !== undefined && ` · 重试中 ${healthSummary.webhookRetrying}`}
                {healthSummary.webhookExhausted7d !== undefined && ` · 终止失败 ${healthSummary.webhookExhausted7d}`}
                {' · 7 天异常 '}{healthSummary.webhookErrors7d}
              </span>
            </SettingsRow>

            {webhookRecentFailures.length > 0 && (
              <ItemGroup className="gap-2 px-4 py-2">
                {webhookRecentFailures.map((item, idx) => (
                  <Item
                    key={`${item.address}:${item.errorCode}:${item.lastAttemptAt}:${idx}`}
                    variant="outline"
                    size="sm"
                  >
                    <ItemContent className="min-w-0">
                      <ItemTitle className="flex flex-wrap items-center gap-2 truncate">
                        <span className="truncate">{item.address}</span>
                        <Badge variant={item.reconciled ? 'outline' : 'secondary'}>
                          {webhookFailureStatusLabel[item.status] ?? item.status} · {item.attempts} 次
                        </Badge>
                        <Badge variant={item.reconciled ? 'outline' : 'destructive'}>
                          {item.reconciled ? '已由后续对账覆盖' : '待对账修复'}
                        </Badge>
                      </ItemTitle>
                      <ItemDescription className="truncate">
                        错误码：{item.errorCode} · 最后尝试：{formatHealthTime(item.lastAttemptAt)}
                      </ItemDescription>
                    </ItemContent>
                  </Item>
                ))}
              </ItemGroup>
            )}

            <SettingsRow
              title="发件对账"
              description="统计最近 7 天内已持久化发件任务的最终状态"
            >
              <span className="text-sm text-muted-foreground tabular-nums">
                成功 {healthSummary.sendSucceeded7d} · 待确认 {healthSummary.sendUnconfirmed} · 失败{' '}
                {healthSummary.sendFailed7d}
              </span>
            </SettingsRow>

            {notifications && (
              <SettingsRow
                title="通知投递"
                description={`最早到期：${formatHealthTime(notifications.oldestDueAt)}${notifications.activeSubscriptions !== undefined ? ` · 浏览器后台订阅 ${notifications.activeSubscriptions} 个` : ''} · 近 7 天在线端已领取 ${notifications.foregroundAcknowledged7d} 次 · 推送服务已受理 ${notifications.pushServiceAccepted7d} 次`}
              >
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <span className="text-sm text-muted-foreground tabular-nums">
                    排队 {notifications.queued} · 无投递回执{' '}
                    {notifications.processedWithoutDelivery7d} · 最终失败 {notifications.failedJobs7d}
                  </span>
                  {missingPushSubscription && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => navigateTo(settingsSectionPath('notifications'))}
                    >
                      查看通知设置
                    </Button>
                  )}
                </div>
              </SettingsRow>
            )}

            {missingPushSubscription && (
              <div className="px-4 pb-2">
                <p className="text-xs text-muted-foreground">
                  当前没有浏览器后台订阅。工作台或客户端在线时仍可接收提醒，旧通知不会补发。
                </p>
              </div>
            )}

            {healthSummary.accounts.length > 0 && (
              <ItemGroup className="gap-2 px-4 py-3">
                {healthSummary.accounts.map((acc) => (
                  <Item key={acc.accountId} variant="outline" size="sm">
                    <ItemContent className="min-w-0">
                      <ItemTitle className="flex items-center gap-2 truncate">
                        <span className="truncate">{acc.address || acc.accountId}</span>
                        <Badge
                          variant={
                            acc.connected && acc.syncState !== 'failed' ? 'outline' : 'destructive'
                          }
                        >
                          {!acc.connected
                            ? '已断开'
                            : acc.syncState === 'failed'
                              ? '同步暂停'
                              : acc.syncState === 'running' || acc.syncState === 'retrying'
                                ? '同步中'
                                : '已连接'}
                        </Badge>
                      </ItemTitle>
                      <ItemDescription className="truncate">
                        本地归档 {acc.localMessageCount.toLocaleString('zh-CN')} 封 · 最近同步{' '}
                        {formatHealthTime(acc.lastSyncedAt || acc.lastCompletedAt)} · 对账修复{' '}
                        {formatHealthTime(acc.lastRepairAt)} · 全量对账{' '}
                        {formatHealthTime(acc.lastFullAt)}
                      </ItemDescription>
                      {acc.syncError && (
                        <p className="truncate text-xs text-destructive">{acc.syncError}</p>
                      )}
                    </ItemContent>
                    <ItemActions>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!acc.connected || resyncingAccountId === acc.accountId}
                        onClick={async () => {
                          setResyncingAccountId(acc.accountId);
                          try {
                            const res = await resyncMail(acc.accountId);
                            if (res.requested) notify.success({ title: '已请求邮箱对账与同步' });
                            else notify.info({ title: '未启动新的邮箱同步', placement: 'top' });
                            await loadHealthSummary();
                          } catch (err) {
                            notify.error({
                              title: '未能启动邮箱对账',
                              description: err instanceof Error && err.message ? err.message : '请稍后重试。',
                            });
                          } finally {
                            setResyncingAccountId(null);
                          }
                        }}
                      >
                        立即对账
                      </Button>
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
            )}
          </>
        )}

        <SettingsRow
          title="浏览器邮件缓存"
          description={`最近快照：${formatSnapshotAge(cacheSnapshot.latestUpdatedAt)} · 后台刷新${
            cacheSnapshot.fetching > 0
              ? `进行中（${cacheSnapshot.fetching} 项）`
              : cacheSnapshot.errors > 0
                ? `最近有 ${cacheSnapshot.errors} 项异常`
                : '结果正常'
          }`}
        >
          <span className="text-sm text-muted-foreground tabular-nums">
            列表命中 {cacheSnapshot.listHits}/{cacheSnapshot.listEntries} · 线程摘要{' '}
            {cacheSnapshot.threadHits}/{cacheSnapshot.threadEntries}
          </span>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup id="debug-more" title="其他业务调试" icon={Bug}>
        <SettingsRow
          title="扩展预留"
          description="后续将按业务模块逐步接入聊天、任务、同步与集成调试信息。"
        />
      </SettingsGroup>
    </div>
  );
}
