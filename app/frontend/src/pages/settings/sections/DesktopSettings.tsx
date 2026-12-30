import { useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HardDrive, Info, RefreshCw, Settings2, UploadCloud } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { openDesktopUpdateDialog } from '@/features/desktop/DesktopUpdateDialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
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

const syncModeLabels = {
  smart: '智能同步（默认）',
  full_offline: '完整离线同步',
  on_demand: '按需读取',
} satisfies Record<SyncMode, string>;

const syncHistoryRangeLabels = {
  days30: '最近 30 天',
  days90: '最近 90 天（默认）',
  days180: '最近 180 天',
  all: '全部历史',
} satisfies Record<SyncHistoryRange, string>;

const MIB = 1024 * 1024;
const MAX_ATTACHMENT_LIMIT_MIB = 4_294_967_295; // Native DesktopSettings uses u32.

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < MIB * 1024) return `${(bytes / MIB).toFixed(1)} MiB`;
  return `${(bytes / (MIB * 1024)).toFixed(2)} GiB`;
}

function AttachmentCacheLimit({
  limit, loading, disabled, saving, onSave,
}: {
  limit?: number;
  loading: boolean;
  disabled: boolean;
  saving: boolean;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(limit ?? ''));
  const value = Number(draft);
  const invalid = limit != null && (!/^\d+$/.test(draft) || value < 1 || value > MAX_ATTACHMENT_LIMIT_MIB);
  const canSave = !disabled && limit != null && !invalid && value !== limit;

  return (
    <SettingsRow
      title="附件存储上限"
      labelFor="attachment-cache-limit"
      loading={loading}
      description={limit == null && !loading
        ? '未能读取附件存储上限'
        : '所有账号共用。缓存和长期保存的文件都计入上限，调低上限时仅回收缓存。'}
    >
      <form className="grid min-w-0 gap-1" onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave(value);
      }}>
        <div className="flex min-w-0 flex-wrap items-center gap-2 @sm:justify-end">
          <WorkspaceInput
            id="attachment-cache-limit"
            appearance="surface"
            className="h-8 w-28 px-2.5 text-right tabular-nums"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? 'attachment-cache-unit attachment-cache-error' : 'attachment-cache-unit'}
            disabled={disabled || limit == null}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          <span id="attachment-cache-unit" className="text-muted-foreground">MiB</span>
          <Button type="submit" size="sm" disabled={!canSave}>
            {saving && <Spinner aria-hidden="true" />}保存
          </Button>
        </div>
        {invalid && (
          <small id="attachment-cache-error" className="text-destructive" role="alert">
            请输入 1 到 {MAX_ATTACHMENT_LIMIT_MIB} 之间的整数。
          </small>
        )}
      </form>
    </SettingsRow>
  );
}

const operation = {
  preferences: 1, channel: 2, syncConfig: 4, syncNow: 8, storage: 16, clearCache: 32, updates: 64, attachmentLimit: 128,
} as const;
type Operation = keyof typeof operation;
const preferenceWrites = operation.preferences | operation.channel | operation.syncConfig | operation.attachmentLimit;
const conflicts: Record<Operation, number> = {
  preferences: preferenceWrites,
  channel: preferenceWrites | operation.updates,
  syncConfig: preferenceWrites | operation.syncNow | operation.clearCache,
  syncNow: operation.syncConfig | operation.syncNow | operation.clearCache | operation.attachmentLimit,
  attachmentLimit: preferenceWrites | operation.storage | operation.clearCache | operation.syncNow,
  storage: operation.storage | operation.clearCache | operation.attachmentLimit,
  clearCache: operation.storage | operation.clearCache | operation.syncConfig | operation.syncNow | operation.attachmentLimit,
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
    enabled: ['desktop-general', 'desktop-storage', 'desktop-sync', 'desktop-updates'].includes(section),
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
    gcTime: cachePolicies.desktopSettings.gcTime,
    refetchInterval: (query) => {
      const phase = query.state.data?.phase;
      return phase === 'initial_bootstrap' || phase === 'background_syncing' ? 2000 : false;
    },
  });
  const updatesQuery = useQuery({
    queryKey: updatesKey,
    queryFn: desktopPlatform.getUpdateStatus,
    enabled: section === 'desktop-updates',
    gcTime: cachePolicies.desktopSettings.gcTime,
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
    const action = patch.attachmentCacheLimitMb !== undefined
      ? 'attachmentLimit'
      : patch.updateChannel === undefined ? 'preferences' : 'channel';
    await runOperation(action, '保存设置失败', async () => {
      await client.cancelQueries({ queryKey: settingsKey, exact: true });
      if (!isCurrentSession()) return;
      // saveSettings replaces the entire native file. Merge the field into
      // its current contents, not a snapshot from an earlier login/render.
      const before = await desktopPlatform.getSettings();
      if (!isCurrentSession()) return;
      const next = { ...before, ...patch };
      if (action !== 'attachmentLimit') client.setQueryData(settingsKey, next);
      try {
        const saved = await desktopPlatform.saveSettings(next);
        if (!isCurrentSession()) return;
        client.setQueryData(settingsKey, saved);
      } catch (error) {
        if (isCurrentSession()) client.setQueryData(settingsKey, before);
        throw error;
      }
      if (action === 'attachmentLimit') {
        notify.success({ title: '附件存储上限已保存' });
        await client.cancelQueries({ queryKey: storageKey, exact: true });
        await client.invalidateQueries({ queryKey: storageKey, exact: true });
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
    const limit = settings?.attachmentCacheLimitMb;
    const savedBytes = stats?.savedAttachmentsBytes;
    const totalBytes = stats && savedBytes != null ? stats.attachmentsBytes + savedBytes : undefined;
    const excess = totalBytes != null && limit != null ? totalBytes - limit * MIB : 0;
    return (
      <SettingsGroup
        id="desktop-storage"
        title="数据与存储"
        description="程序和本地数据分开存放。附件占用统计包含本机数据目录中的所有账号。"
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
              ? `数据缓存 ${formatBytes(stats.totalCacheBytes)}，其中当前账号数据库 ${formatBytes(stats.databaseBytes)}。不含临时附件和长期保存的文件。`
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
        <SettingsRow
          title="附件占用"
          description={
            stats ? (
              <>
                {totalBytes != null && <>合计 {formatBytes(totalBytes)} · </>}
                缓存 {formatBytes(stats.attachmentsBytes)} · 长期保存 {savedBytes != null ? formatBytes(savedBytes) : '未统计'}
                {storageQuery.isError && <span role="alert"> · 刷新失败，显示上次统计</span>}
                {excess > 0 && savedBytes != null && limit != null && savedBytes >= limit * MIB && (
                  <span className="block">长期保存的文件已占满额度，可提高上限。</span>
                )}
              </>
            ) : storageQuery.isError ? '未能读取附件占用' : '正在统计…'
          }
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2 @sm:justify-end">
            {excess > 0 && (
              <Badge variant="warning-light" role="status">超出上限 {formatBytes(excess)}</Badge>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={storageQuery.isFetching || busy('storage')}
              onClick={() => void storageQuery.refetch()}
            >
              {storageQuery.isFetching ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              刷新统计
            </Button>
          </div>
        </SettingsRow>
        <AttachmentCacheLimit
          key={`${renderedScope}:${limit}`}
          limit={limit}
          loading={preferencesLoading}
          disabled={busy('attachmentLimit')}
          saving={Boolean(active & operation.attachmentLimit)}
          onSave={(attachmentCacheLimitMb) => void patchSettings({ attachmentCacheLimitMb })}
        />
        <SettingsRow title="清理附件缓存" description="清理当前账号的受管原件缓存和缩略图，保留长期保存的文件。">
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
          <Select
            items={syncModeLabels}
            value={mode}
            disabled={!settings || busy('syncConfig')}
            onValueChange={(value: SyncMode | null) => {
              if (value !== null) void changeSyncMode({ syncMode: value });
            }}
          >
            <SelectTrigger aria-label="同步模式">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(syncModeLabels).map(([value, label]) => (
                <SelectItem key={value} value={value}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow title="历史同步范围" loading={preferencesLoading} description="后台主动同步的最近时间跨度。">
          <Select
            items={syncHistoryRangeLabels}
            value={range}
            disabled={!settings || busy('syncConfig')}
            onValueChange={(value: SyncHistoryRange | null) => {
              if (value !== null) void changeSyncMode({ syncHistoryRange: value });
            }}
          >
            <SelectTrigger aria-label="历史同步范围">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(syncHistoryRangeLabels).map(([value, label]) => (
                <SelectItem key={value} value={value}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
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
        <SettingsRow title="更新渠道" description="当前客户端仅接入正式签名更新渠道。">
          <Badge variant="outline">Stable（正式版）</Badge>
        </SettingsRow>
        <SettingsRow title="自动检查更新" loading={preferencesLoading} description="启动时与后台每小时检查一次可用更新。">
          <Switch
            checked={settings?.autoCheckUpdates ?? true}
            disabled={!settings || busy('preferences')}
            onCheckedChange={(checked: boolean) => void patchSettings({ autoCheckUpdates: checked })}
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
