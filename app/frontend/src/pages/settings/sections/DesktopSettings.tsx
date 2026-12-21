import { useEffect, useState } from 'react';
import { HardDrive, Info, RefreshCw, Settings2, UploadCloud } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Badge } from '@/components/reui/badge';
import { openDesktopUpdateDialog } from '@/features/desktop/DesktopUpdateDialog';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  desktopPlatform,
  type DesktopAboutInfo,
  type DesktopSettings,
  type StorageStats,
  type SyncHistoryRange,
  type SyncMode,
  type SyncStatusSnapshot,
  type UpdateStatusSnapshot,
} from '@/lib/platform';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function DesktopSettings({ section }: { section: string }) {
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [sync, setSync] = useState<SyncStatusSnapshot | null>(null);
  const [updates, setUpdates] = useState<UpdateStatusSnapshot | null>(null);
  const [about, setAbout] = useState<DesktopAboutInfo | null>(null);
  const [busy, setBusy] = useState(false);

  async function refreshAll(): Promise<void> {
    const [s, st, sy, up, ab] = await Promise.all([
      desktopPlatform.getSettings(),
      desktopPlatform.storageStats(),
      desktopPlatform.getSyncStatus(),
      desktopPlatform.getUpdateStatus(),
      desktopPlatform.aboutInfo(),
    ]);
    setSettings(s);
    setStats(st);
    setSync(sy);
    setUpdates(up);
    setAbout(ab);
  }

  useEffect(() => {
    void refreshAll().catch(() => {});
  }, [section]);

  useEffect(() => {
    if (section !== 'desktop-sync') return;
    if (sync?.phase !== 'initial_bootstrap' && sync?.phase !== 'background_syncing') return;
    const timer = setInterval(() => {
      void desktopPlatform
        .getSyncStatus()
        .then((next) => setSync(next))
        .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [section, sync?.phase]);

  async function patchSettings(patch: Partial<DesktopSettings>): Promise<void> {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      const saved = await desktopPlatform.saveSettings(next);
      setSettings(saved);
    } catch (err) {
      notify.error({ title: err instanceof Error ? err.message : '保存设置失败' });
    }
  }

  if (section === 'desktop-general') {
    return (
      <SettingsGroup id="desktop-general" title="桌面客户端常规" icon={Settings2}>
        <SettingsRow title="开机自动启动" description="登录 Windows 后自动启动并最小化到托盘。">
          <Switch
            checked={settings?.launchAtStartup ?? false}
            onCheckedChange={(checked: boolean) => void patchSettings({ launchAtStartup: checked })}
          />
        </SettingsRow>
        <SettingsRow title="关闭窗口时最小化到托盘" description="关闭主窗口时保持后台同步与原生通知。">
          <Switch
            checked={settings?.minimizeToTrayOnClose ?? true}
            onCheckedChange={(checked: boolean) => void patchSettings({ minimizeToTrayOnClose: checked })}
          />
        </SettingsRow>
        <SettingsRow title="启动时恢复窗口大小与位置" description="记录并恢复上次关闭时的窗口尺寸和最大化状态。">
          <Switch
            checked={settings?.restoreWindowOnStartup ?? true}
            onCheckedChange={(checked: boolean) => void patchSettings({ restoreWindowOnStartup: checked })}
          />
        </SettingsRow>
      </SettingsGroup>
    );
  }

  if (section === 'desktop-storage') {
    return (
      <SettingsGroup
        id="desktop-storage"
        title="数据与存储"
        description="程序安装目录与本地数据目录相互独立；本地数据库、附件缓存、配置与日志均保存在数据存储目录。"
        icon={HardDrive}
      >
        <SettingsRow title="安装目录" description={stats?.installRoot ?? '正在读取…'}>
          <Button variant="outline" size="sm" onClick={() => void desktopPlatform.openInstallDir()}>
            打开安装目录
          </Button>
        </SettingsRow>
        <SettingsRow title="数据存储目录" description={stats?.dataRoot ?? stats?.dataDir ?? '正在读取…'}>
          <Button variant="outline" size="sm" onClick={() => void desktopPlatform.openDataDir()}>
            打开数据目录
          </Button>
        </SettingsRow>
        <SettingsRow
          title="磁盘占用统计"
          description={
            stats
              ? `SQLite 数据库 ${formatBytes(stats.databaseBytes)} · 附件缓存 ${formatBytes(stats.attachmentsBytes)} · 总缓存 ${formatBytes(stats.totalCacheBytes)}`
              : '正在统计…'
          }
        >
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void desktopPlatform
                .backupDatabase()
                .then((dest) => notify.success({ title: `已创建一致性备份：${dest}` }))
                .catch((err) => notify.error({ title: String(err) }))
                .finally(() => setBusy(false));
            }}
          >
            备份数据库
          </Button>
        </SettingsRow>
        <SettingsRow title="清理附件缓存" description="仅删除已下载的临时附件与缩略图缓存。">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void desktopPlatform
                .clearAttachments()
                .then((bytes) => {
                  notify.success({ title: `已清理附件缓存 ${formatBytes(bytes)}` });
                  return refreshAll();
                })
                .finally(() => setBusy(false));
            }}
          >
            清理附件缓存
          </Button>
        </SettingsRow>
        <SettingsRow title="清理可重建缓存" description="清理本地邮件/会话镜像缓存，保留未完成操作队列与草稿。">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void desktopPlatform
                .clearRebuildableCache()
                .then(() => {
                  notify.success({ title: '已清理可重建缓存' });
                  return refreshAll();
                })
                .finally(() => setBusy(false));
            }}
          >
            清理可重建缓存
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  }

  if (section === 'desktop-sync') {
    const mode = settings?.syncMode ?? 'smart';
    const range = settings?.syncHistoryRange ?? 'days90';
    const phaseLabel = (() => {
      switch (sync?.phase) {
        case 'initial_bootstrap':
        case 'background_syncing':
          return '正在回填';
        case 'completed':
          return '已同步';
        case 'paused':
          return '已暂停';
        case 'error':
          return '失败';
        default:
          return '未开始';
      }
    })();
    const threadsCount = sync?.syncedThreads ?? sync?.syncedItems ?? 0;
    const bodiesCount = sync?.syncedBodies ?? 0;
    const coverageText =
      sync?.coverageFrom && sync?.coverageTo
        ? `${sync.coverageFrom} ~ ${sync.coverageTo}`
        : '尚无覆盖日期';
    const progressPct =
      sync?.totalItems && sync.totalItems > 0
        ? ` · ${Math.min(100, Math.round((threadsCount / sync.totalItems) * 100))}%`
        : '';
    const statusDescription =
      sync?.phase === 'error'
        ? `${sync.lastError ?? '同步失败'} · 已入库 ${threadsCount} 个线程、${bodiesCount} 篇正文 · 覆盖 ${coverageText}`
        : mode === 'on_demand'
          ? `按需模式（未启动后台历史回填）· 本地已缓存 ${threadsCount} 个线程、${bodiesCount} 篇正文`
          : `已入库 ${threadsCount} 个线程、${bodiesCount} 篇正文${progressPct} · 覆盖 ${coverageText}${
              sync?.lastSyncedAt ? ` · 最近成功：${sync.lastSyncedAt}` : ''
            }`;

    return (
      <SettingsGroup id="desktop-sync" title="本地同步策略" icon={UploadCloud}>
        <SettingsRow title="同步模式" description="决定本地 SQLite 的预拉取和离线可用范围。">
          <select
            aria-label="同步模式"
            value={mode}
            onChange={(e) => {
              const nextMode = e.target.value as SyncMode;
              void desktopPlatform.setSyncMode(nextMode, range).then((sy) => {
                setSync(sy);
                return refreshAll();
              });
            }}
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm"
          >
            <option value="smart">智能同步（默认）</option>
            <option value="full_offline">完整离线同步</option>
            <option value="on_demand">按需读取</option>
          </select>
        </SettingsRow>
        <SettingsRow title="历史同步范围" description="后台主动同步的最近时间跨度。">
          <select
            aria-label="历史同步范围"
            value={range}
            onChange={(e) => {
              const nextRange = e.target.value as SyncHistoryRange;
              void desktopPlatform.setSyncMode(mode, nextRange).then((sy) => {
                setSync(sy);
                return refreshAll();
              });
            }}
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm"
          >
            <option value="days30">最近 30 天</option>
            <option value="days90">最近 90 天（默认）</option>
            <option value="days180">最近 180 天</option>
            <option value="all">全部历史</option>
          </select>
        </SettingsRow>
        <SettingsRow title="同步状态" description={statusDescription}>
          <div className="flex items-center gap-2">
            <Badge variant={sync?.phase === 'error' ? 'destructive' : 'outline'}>{phaseLabel}</Badge>
            {mode !== 'on_demand' && (
              <Button
                variant="outline"
                size="sm"
                disabled={
                  busy ||
                  sync?.phase === 'initial_bootstrap' ||
                  sync?.phase === 'background_syncing'
                }
                onClick={() => {
                  setBusy(true);
                  void desktopPlatform
                    .triggerMailSync(null, true)
                    .then((next) => setSync(next))
                    .catch((err) => notify.error({ title: String(err) }))
                    .finally(() => setBusy(false));
                }}
              >
                {sync?.phase === 'error' ? '重试同步' : '立即同步'}
              </Button>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>
    );
  }

  if (section === 'desktop-updates') {
    return (
      <SettingsGroup id="desktop-updates" title="软件更新" icon={RefreshCw}>
        <SettingsRow
          title="当前客户端版本"
          description={
            updates?.available
              ? `发现新版本 v${updates.available.version}`
              : `当前状态：${updates?.state ?? 'idle'}`
          }
        >
          <div className="flex items-center gap-2">
            <Badge variant="outline">v{updates?.currentVersion ?? about?.version ?? '0.1.0'}</Badge>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void desktopPlatform
                  .checkUpdates()
                  .then((next) => {
                    setUpdates(next);
                    if (next.state === 'up_to_date') notify.success({ title: '当前已是最新版本' });
                    else if (next.available) openDesktopUpdateDialog();
                  })
                  .catch((err) => notify.error({ title: String(err) }))
                  .finally(() => setBusy(false));
              }}
            >
              检查更新
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow title="更新渠道" description="Stable 为正式渠道，Beta 可提前体验测试版本。">
          <select
            aria-label="更新渠道"
            value={settings?.updateChannel ?? 'stable'}
            onChange={(e) => void patchSettings({ updateChannel: e.target.value })}
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm"
          >
            <option value="stable">Stable（正式版）</option>
            <option value="beta">Beta（测试版）</option>
          </select>
        </SettingsRow>
        <SettingsRow title="自动检查更新" description="启动时与后台每小时检查一次可用更新。">
          <Switch
            checked={settings?.autoCheckUpdates ?? true}
            onCheckedChange={(checked: boolean) => void patchSettings({ autoCheckUpdates: checked })}
          />
        </SettingsRow>
        <SettingsRow title="自动下载更新" description="发现新版本后在后台静默下载，不打断当前工作。">
          <Switch
            checked={settings?.autoDownloadUpdates ?? true}
            onCheckedChange={(checked: boolean) => void patchSettings({ autoDownloadUpdates: checked })}
          />
        </SettingsRow>
        <SettingsRow title="退出时自动安装" description="已在后台准备就绪的更新将在退出应用时安装。">
          <Switch
            checked={settings?.installUpdatesOnQuit ?? false}
            onCheckedChange={(checked: boolean) => void patchSettings({ installUpdatesOnQuit: checked })}
          />
        </SettingsRow>
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup id="desktop-about" title="关于 GetRich 桌面端" icon={Info}>
      <SettingsRow title="客户端版本">
        <Badge variant="outline">v{about?.version ?? '0.1.0'}</Badge>
      </SettingsRow>
      <SettingsRow title="运行环境" description={about ? `${about.os} (${about.arch})` : 'Windows'}>
        <Badge variant="outline">API v{about?.apiVersion ?? '1'}</Badge>
      </SettingsRow>
      <SettingsRow title="本地数据库 Schema 版本">
        <Badge variant="outline">v{about?.schemaVersion ?? 1}</Badge>
      </SettingsRow>
      <SettingsRow title="开源仓库" description={about?.repositoryUrl ?? 'https://github.com/KevinLaucn/GetRich'}>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void desktopPlatform.openExternalUrl(
              about?.repositoryUrl ?? 'https://github.com/KevinLaucn/GetRich',
            )
          }
        >
          查看项目主页
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
