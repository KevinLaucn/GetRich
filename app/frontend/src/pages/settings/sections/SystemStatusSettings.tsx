import { Spinner } from '@/components/ui/spinner';
import { useCallback, useState } from 'react';
import { Activity, HardDrive, Mail, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { navigateTo } from '@/lib/browser-navigation';
import { useWebDavSettings } from '@/features/webdav/useWebDavSettings';
import { formatWebDavBytes, webdavErrorMessage } from '@/features/webdav/webdav-format';
import { webdavApi, webdavSettingsKey } from '@/services/webdav';
import { appQueryClient } from '@/lib/query-client';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { settingsSectionPath } from '../settings-sections';

export interface SystemStatusSettingsProps {
  live: boolean;
  isSuperAdmin: boolean;
}

const storageStateMeta: Record<
  string,
  { label: string; variant: 'success-light' | 'warning-light' | 'destructive-light' | 'outline' }
> = {
  healthy: { label: '已连接', variant: 'success-light' },
  not_configured: { label: '未配置', variant: 'outline' },
  auth_failed: { label: '鉴权失败', variant: 'destructive-light' },
  unreachable: { label: '连接异常', variant: 'destructive-light' },
};

export function SystemStatusSettings({ live, isSuperAdmin }: SystemStatusSettingsProps) {
  const webdavQuery = useWebDavSettings(live);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');

  const handleRefresh = useCallback(async () => {
    if (!live || !webdavQuery.eligible || probing) return;
    setProbing(true);
    setProbeError('');
    try {
      const fresh = await webdavApi.getSettings(isSuperAdmin);
      appQueryClient.setQueryData(webdavSettingsKey(webdavQuery.scope), fresh);
    } catch (error) {
      setProbeError(webdavErrorMessage(error, '刷新 WebDAV 状态失败'));
    } finally {
      setProbing(false);
    }
  }, [isSuperAdmin, live, probing, webdavQuery.eligible, webdavQuery.scope]);

  const data = webdavQuery.data;
  const r2Meta = data ? storageStateMeta[data.storageState] ?? storageStateMeta.unreachable : null;
  const protocolHealthy = Boolean(data?.enabled && data?.storageState === 'healthy');

  return (
    <div className="space-y-6">
      <SettingsGroup id="system-webdav" title="WebDAV 服务" icon={HardDrive}>
        <SettingsRow
          title="功能开关"
          description={
            !live
              ? '切换到真实数据后可查看服务端 WebDAV 状态。'
              : data?.enabled
                ? '已启用，允许通过 /dav/ 入口同步。'
                : '当前已关闭。'
          }
          loading={live && webdavQuery.eligible && webdavQuery.isPending}
        >
          {live && data && (
            <div className="flex items-center gap-2">
              <Badge variant={data.enabled ? 'success-light' : 'outline'}>
                {data.enabled ? '已启用' : '已关闭'}
              </Badge>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={probing}
                onClick={() => void handleRefresh()}
              >
                {probing ? <Spinner className="size-3.5" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                检查
              </Button>
            </div>
          )}
        </SettingsRow>

        {probeError && (
          <div className="px-4 py-2.5">
            <p role="alert" className="text-sm text-destructive">
              {probeError}
            </p>
          </div>
        )}

        {live && webdavQuery.isError && (
          <SettingsRow title="无法读取 WebDAV 状态">
            <Button type="button" size="sm" variant="outline" onClick={() => void webdavQuery.refetch()}>
              重试
            </Button>
          </SettingsRow>
        )}

        {live && data && (
          <>
            <SettingsRow
              title="协议服务状态"
              description={
                protocolHealthy
                  ? `入口：${data.serviceUrl} · 活跃凭据 ${data.activeCredentialCount} 个`
                  : !data.enabled
                    ? '功能未启用，新的 WebDAV 协议请求将被拒绝。'
                    : data.storageMessage || 'R2 存储检查未通过，服务不可用。'
              }
            >
              <Badge
                variant={
                  protocolHealthy
                    ? 'success-light'
                    : !data.enabled
                      ? 'outline'
                      : 'destructive-light'
                }
              >
                {protocolHealthy ? '运行正常' : !data.enabled ? '已停用' : '服务不可用'}
              </Badge>
            </SettingsRow>

            <SettingsRow
              title="R2 存储连接"
              description={
                data.checkedAt ? (
                  <span>
                    最近探测：<DateTimeText value={data.checkedAt} mode="compact" />
                    {data.enabled && data.storageState === 'healthy'
                      ? ` · 已用 ${formatWebDavBytes(data.usedBytes)}`
                      : ''}
                  </span>
                ) : (
                  '使用 getrich-storage 私有桶 webdav/ 前缀'
                )
              }
            >
              {r2Meta && <Badge variant={r2Meta.variant}>{r2Meta.label}</Badge>}
            </SettingsRow>

            <SettingsRow
              title="最近访问与错误"
              description={
                data.lastErrorSummary
                  ? `最近异常：${data.lastErrorSummary}`
                  : '近期无异常错误记录'
              }
            >
              <span className="text-sm text-muted-foreground">
                {data.lastAccessedAt ? (
                  <DateTimeText value={data.lastAccessedAt} mode="compact" />
                ) : (
                  '暂无访问'
                )}
              </span>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

      <SettingsGroup id="system-other" title="其他核心服务" icon={Activity}>
        <SettingsRow
          title="邮件服务健康摘要"
          description="查看 Gmail 同步、Webhook 队列、发件对账与通知投递详情。"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => navigateTo(settingsSectionPath('debug'))}
          >
            <Mail className="size-3.5" aria-hidden="true" />
            前往查看
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
