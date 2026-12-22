import { useRef, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HardDrive, Info, RefreshCw, Settings2, UploadCloud } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Badge } from '@/components/reui/badge';
import { openDesktopUpdateDialog } from '@/features/desktop/DesktopUpdateDialog';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { cachePolicies, getCacheSessionGeneration, subscribeCacheScope } from '@/lib/query-client';
import {
  desktopPlatform,
  getActiveDesktopServer,
  type DesktopSettings,
  type SyncHistoryRange,
  type SyncMode,
} from '@/lib/platform';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const operation = {
  preferences: 1, channel: 2, syncConfig: 4, syncNow: 8, storage: 16, clearCache: 32, updates: 64,
} as const;
type Operation = keyof typeof operation;
const preferenceWrites = operation.preferences | operation.channel | operation.syncConfig;
const conflicts: Record<Operation, number> = {
  preferences: preferenceWrites,
  channel: preferenceWrites | operation.updates,
  syncConfig: preferenceWrites | operation.syncNow | operation.clearCache,
  syncNow: operation.syncConfig | operation.syncNow | operation.clearCache,
  storage: operation.storage | operation.clearCache,
  clearCache: operation.storage | operation.clearCache | operation.syncConfig | operation.syncNow,
  updates: operation.updates | operation.channel,
};
// The native preferences file and operation state survive a section unmount.
let activeOperations = 0;
const operationListeners = new Set<() => void>();
function subscribeOperations(listener: () => void) {
  operationListeners.add(listener);
  return () => { operationListeners.delete(listener); };
}
const getOperations = () => activeOperations;
function setOperations(next: number) {
  activeOperations = next;
  operationListeners.forEach((listener) => listener());
}

export function DesktopSettings({ section, accountEmail }: { section: string; accountEmail: string }) {
  const client = useQueryClient();
  const active = useSyncExternalStore(subscribeOperations, getOperations);
  const busy = (action: Operation) => Boolean(active & conflicts[action]);
  const cacheGeneration = useSyncExternalStore(subscribeCacheScope, getCacheSessionGeneration);
  const server = getActiveDesktopServer();
  const renderedScope = JSON.stringify([server, accountEmail, cacheGeneration]);
  const currentScope = useRef(renderedScope);
  currentScope.current = renderedScope;
  const queryScope = ['desktop-settings', server, accountEmail, cacheGeneration] as const;
  // Native reads differ by cost and scope. Storage stats can walk the cache directory;
  // do not run it for General, Sync, Updates, or About.
  const settingsKey = [...queryScope, 'preferences'] as const;
  const storageKey = [...queryScope, 'storage'] as const;
  const syncKey = [...queryScope, 'sync'] as const;
  const updatesKey = [...queryScope, 'updates'] as const;
  const aboutKey = [...queryScope, 'about'] as const;
  const settingsQuery = useQuery({
    queryKey: settingsKey,
    queryFn: desktopPlatform.getSettings,
    enabled: ['desktop-general', 'desktop-sync', 'desktop-updates'].includes(section),
    ...cachePolicies.userPreferences,
  });
  const storageQuery = useQuery({
    queryKey: storageKey,
    queryFn: desktopPlatform.storageStats,
    enabled: section === 'desktop-storage',
    ...cachePolicies.userPreferences,
  });
  const syncQuery = useQuery({
    queryKey: syncKey,
    queryFn: desktopPlatform.getSyncStatus,
    enabled: section === 'desktop-sync',
    gcTime: cachePolicies.mailList.gcTime,
    refetchInterval: (query) => {
      const phase = query.state.data?.phase;
      return phase === 'initial_bootstrap' || phase === 'background_syncing' ? 2000 : false;
    },
  });
  const updatesQuery = useQuery({
    queryKey: updatesKey,
    queryFn: desktopPlatform.getUpdateStatus,
    enabled: section === 'desktop-updates',
    gcTime: cachePolicies.mailList.gcTime,
  });
  const aboutQuery = useQuery({
    queryKey: aboutKey,
    queryFn: desktopPlatform.aboutInfo,
    enabled: section === 'desktop-about',
    ...cachePolicies.staticConfig,
  });
  const settings = settingsQuery.data;
  const stats = storageQuery.data;
  const sync = syncQuery.data;
  const updates = updatesQuery.data;
  const about = aboutQuery.data;
  const preferencesLoading = !settings && settingsQuery.isPending;

  // Tauri commands do not support transport cancellation; ignore writes from
  // a previous login rather than filling a cache that was just cleared.
  const isCurrentSession = () =>
    currentScope.current === renderedScope && cacheGeneration === getCacheSessionGeneration() &&
    server === getActiveDesktopServer();

  async function runOperation(action: Operation, fallback: string, run: () => Promise<void>): Promise<void> {
    if (!isCurrentSession() || (activeOperations & conflicts[action])) return;
    setOperations(activeOperations | operation[action]);
    try {
      await run();
    } catch (error) {
      if (isCurrentSession()) notify.error({ title: error instanceof Error ? error.message : String(error || fallback) });
    } finally {
      setOperations(activeOperations & ~operation[action]);
    }
  }

  async function patchSettings(patch: Partial<DesktopSettings>): Promise<void> {
    if (!settings) return;
    await runOperation(patch.updateChannel === undefined ? 'preferences' : 'channel', '保存设置失败', async () => {
      await client.cancelQueries({ queryKey: settingsKey, exact: true });
      if (!isCurrentSession()) return;
      // saveSettings replaces the entire native file. Merge the field into
      // its current contents, not a snapshot from an earlier login/render.
      const before = await desktopPlatform.getSettings();
      if (!isCurrentSession()) return;
      const next = { ...before, ...patch };
      client.setQueryData(settingsKey, next);
      try {
        const saved = await desktopPlatform.saveSettings(next);
        if (isCurrentSession()) client.setQueryData(settingsKey, saved);
      } catch (error) {
        if (isCurrentSession()) client.setQueryData(settingsKey, before);
        throw error;
      }
    });
  }

  async function changeSyncMode(patch: Partial<Pick<DesktopSettings, 'syncMode' | 'syncHistoryRange'>>): Promise<void> {
    if (!settings) return;
    await runOperation('syncConfig', '保存同步设置失败', async () => {
      await client.cancelQueries({ queryKey: settingsKey, exact: true });
      if (!isCurrentSession()) return;
      const before = await desktopPlatform.getSettings();
      if (!isCurrentSession()) return;
      const saved = { ...before, ...patch };
      const next = await desktopPlatform.setSyncMode(saved.syncMode, saved.syncHistoryRange);
      if (!isCurrentSession()) return;
      await client.cancelQueries({ queryKey: syncKey, exact: true });
      if (!isCurrentSession()) return;
      client.setQueryData(syncKey, next);
      client.setQueryData(settingsKey, saved);
    });
  }

  if (section === 'desktop-general') {
    return (
      <SettingsGroup id="desktop-general" title="桌面客户端常规" icon={Settings2}>
        <SettingsRow title="开机自动启动" loading={preferencesLoading} description={!settings && settingsQuery.isError ? '未能读取桌面设置' : '登录 Windows 后自动启动并最小化到托盘。'}>
          <Switch
            checked={settings?.launchAtStartup ?? false}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ launchAtStartup: checked })}
          />
        </SettingsRow>
        <SettingsRow title="关闭窗口时最小化到托盘" loading={preferencesLoading} description="关闭主窗口时保持后台同步与原生通知。">
          <Switch
            checked={settings?.minimizeToTrayOnClose ?? true}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ minimizeToTrayOnClose: checked })}
          />
        </SettingsRow>
        <SettingsRow title="启动时恢复窗口大小与位置" loading={preferencesLoading} description="记录并恢复上次关闭时的窗口尺寸和最大化状态。">
          <Switch
            checked={settings?.restoreWindowOnStartup ?? true}
            disabled={!settings || busy('preferences')}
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
        <SettingsRow title="安装目录" description={stats?.installRoot ?? (storageQuery.isError ? '未能读取目录' : '正在读取…')}>
          <Button variant="outline" size="sm" onClick={() => void desktopPlatform.openInstallDir()}>
            打开安装目录
          </Button>
        </SettingsRow>
        <SettingsRow title="数据存储目录" description={stats?.dataRoot ?? stats?.dataDir ?? (storageQuery.isError ? '未能读取目录' : '正在读取…')}>
          <Button variant="outline" size="sm" onClick={() => void desktopPlatform.openDataDir()}>
            打开数据目录
          </Button>
        </SettingsRow>
        <SettingsRow
          title="磁盘占用统计"
          description={
            stats
              ? `SQLite 数据库 ${formatBytes(stats.databaseBytes)} · 附件缓存 ${formatBytes(stats.attachmentsBytes)} · 总缓存 ${formatBytes(stats.totalCacheBytes)}`
              : storageQuery.isError ? '未能读取磁盘占用' : '正在统计…'
          }
        >
          <Button
            variant="outline"
            size="sm"
            disabled={busy('storage')}
            onClick={() => void runOperation('storage', '备份数据库失败', async () => {
              const dest = await desktopPlatform.backupDatabase();
              if (isCurrentSession()) notify.success({ title: `已创建一致性备份：${dest}` });
            })}
          >
            备份数据库
          </Button>
        </SettingsRow>
        <SettingsRow title="清理附件缓存" description="仅删除已下载的临时附件与缩略图缓存。">
          <Button
            variant="outline"
            size="sm"
            disabled={busy('storage')}
            onClick={() => void runOperation('storage', '清理附件缓存失败', async () => {
              const bytes = await desktopPlatform.clearAttachments();
              if (!isCurrentSession()) return;
              notify.success({ title: `已清理附件缓存 ${formatBytes(bytes)}` });
              await client.invalidateQueries({ queryKey: storageKey, exact: true });
            })}
          >
            清理附件缓存
          </Button>
        </SettingsRow>
        <SettingsRow title="清理可重建缓存" description="清理本地邮件/会话镜像缓存，保留未完成操作队列与草稿。">
          <Button
            variant="outline"
            size="sm"
            disabled={busy('clearCache')}
            onClick={() => void runOperation('clearCache', '清理可重建缓存失败', async () => {
              await desktopPlatform.clearRebuildableCache();
              if (!isCurrentSession()) return;
              notify.success({ title: '已清理可重建缓存' });
              await Promise.all([
                client.invalidateQueries({ queryKey: storageKey, exact: true }),
                client.invalidateQueries({ queryKey: syncKey, exact: true }),
              ]);
            })}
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
    const statusDescription = !sync
      ? (syncQuery.isError ? '未能读取同步状态' : '正在读取同步状态…')
      : sync.phase === 'error'
        ? `${sync.lastError ?? '同步失败'} · 已入库 ${threadsCount} 个线程、${bodiesCount} 篇正文 · 覆盖 ${coverageText}`
        : mode === 'on_demand'
          ? `按需模式（未启动后台历史回填）· 本地已缓存 ${threadsCount} 个线程、${bodiesCount} 篇正文`
          : `已入库 ${threadsCount} 个线程、${bodiesCount} 篇正文${progressPct} · 覆盖 ${coverageText}${
              sync?.lastSyncedAt ? ` · 最近成功：${sync.lastSyncedAt}` : ''
            }`;

    return (
      <SettingsGroup id="desktop-sync" title="本地同步策略" icon={UploadCloud}>
        <SettingsRow title="同步模式" loading={preferencesLoading} description={!settings && settingsQuery.isError ? '未能读取桌面设置' : '决定本地 SQLite 的预拉取和离线可用范围。'}>
          <select
            aria-label="同步模式"
            value={mode}
            disabled={!settings || busy('syncConfig')}
            onChange={(e) => void changeSyncMode({ syncMode: e.target.value as SyncMode })}
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm"
          >
            <option value="smart">智能同步（默认）</option>
            <option value="full_offline">完整离线同步</option>
            <option value="on_demand">按需读取</option>
          </select>
        </SettingsRow>
        <SettingsRow title="历史同步范围" loading={preferencesLoading} description="后台主动同步的最近时间跨度。">
          <select
            aria-label="历史同步范围"
            value={range}
            disabled={!settings || busy('syncConfig')}
            onChange={(e) => void changeSyncMode({ syncHistoryRange: e.target.value as SyncHistoryRange })}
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
            {sync && <Badge variant={sync.phase === 'error' ? 'destructive' : 'outline'}>{phaseLabel}</Badge>}
            {mode !== 'on_demand' && (
              <Button
                variant="outline"
                size="sm"
                disabled={
                  busy('syncNow') ||
                  !settings ||
                  sync?.phase === 'initial_bootstrap' ||
                  sync?.phase === 'background_syncing'
                }
                onClick={() => void runOperation('syncNow', '启动同步失败', async () => {
                  const next = await desktopPlatform.triggerMailSync(null, true);
                  if (isCurrentSession()) client.setQueryData(syncKey, next);
                })}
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
              : updates ? `当前状态：${updates.state}` : updatesQuery.isError ? '未能读取更新状态' : '正在读取更新状态…'
          }
        >
          <div className="flex items-center gap-2">
            {updates?.currentVersion && <Badge variant="outline">v{updates.currentVersion}</Badge>}
            <Button
              variant="outline"
              size="sm"
              disabled={busy('updates')}
              onClick={() => void runOperation('updates', '检查更新失败', async () => {
                const next = await desktopPlatform.checkUpdates();
                if (!isCurrentSession()) return;
                client.setQueryData(updatesKey, next);
                if (next.state === 'up_to_date') notify.success({ title: '当前已是最新版本' });
                else if (next.available) openDesktopUpdateDialog();
              })}
            >
              检查更新
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow title="更新渠道" loading={preferencesLoading} description={!settings && settingsQuery.isError ? '未能读取桌面设置' : 'Stable 为正式渠道，Beta 可提前体验测试版本。'}>
          <select
            aria-label="更新渠道"
            value={settings?.updateChannel ?? 'stable'}
            disabled={!settings || busy('channel')}
            onChange={(e) => void patchSettings({ updateChannel: e.target.value })}
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm"
          >
            <option value="stable">Stable（正式版）</option>
            <option value="beta">Beta（测试版）</option>
          </select>
        </SettingsRow>
        <SettingsRow title="自动检查更新" loading={preferencesLoading} description="启动时与后台每小时检查一次可用更新。">
          <Switch
            checked={settings?.autoCheckUpdates ?? true}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ autoCheckUpdates: checked })}
          />
        </SettingsRow>
        <SettingsRow title="自动下载更新" loading={preferencesLoading} description="发现新版本后在后台静默下载，不打断当前工作。">
          <Switch
            checked={settings?.autoDownloadUpdates ?? true}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ autoDownloadUpdates: checked })}
          />
        </SettingsRow>
        <SettingsRow title="退出时自动安装" loading={preferencesLoading} description="已在后台准备就绪的更新将在退出应用时安装。">
          <Switch
            checked={settings?.installUpdatesOnQuit ?? false}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ installUpdatesOnQuit: checked })}
          />
        </SettingsRow>
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup id="desktop-about" title="关于 GetRich 桌面端" icon={Info}>
      <SettingsRow title="客户端版本" description={!about ? (aboutQuery.isError ? '未能读取客户端信息' : '正在读取…') : undefined}>
        {about && <Badge variant="outline">v{about.version}</Badge>}
      </SettingsRow>
      <SettingsRow title="运行环境" description={about ? `${about.os} (${about.arch})` : undefined}>
        {about && <Badge variant="outline">API v{about.apiVersion}</Badge>}
      </SettingsRow>
      <SettingsRow title="本地数据库 Schema 版本">
        {about && <Badge variant="outline">v{about.schemaVersion}</Badge>}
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
