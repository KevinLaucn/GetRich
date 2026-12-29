import { lazy } from 'react';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/spinner';
import { toolPaths, workspacePaths, workspaceSettingsPath } from '@/config/page-paths';
import { useToolsSettings } from '@/features/tools/useToolsSettings';
import { useWebDavSettings } from '@/features/webdav/useWebDavSettings';
import { navigateTo } from '@/lib/browser-navigation';
import { useVaultwardenOrigin } from '@/services/integrations/vaultwarden-capability';

const ToolsPage = lazy(() => import('@/features/tools/ToolsPage'));
const ShippingRatePage = lazy(() =>
  import('@/features/tools/ShippingRatePage').then(({ ShippingRatePage }) => ({
    default: ShippingRatePage,
  })),
);
const WebDavPage = lazy(() => import('@/features/webdav/WebDavPage'));
const VaultPage = lazy(() =>
  import('./vault/VaultPage').then(({ VaultPage }) => ({ default: VaultPage })),
);

export function useWorkspaceTools(active: boolean) {
  const vaultEnabled = Boolean(useVaultwardenOrigin());
  const shippingQuery = useToolsSettings(active);
  const webdavQuery = useWebDavSettings(active);
  const shipping =
    shippingQuery.eligible && !shippingQuery.isError && shippingQuery.data?.effectiveEnabled
      ? shippingQuery.data
      : null;
  // Keep the storage status and recovery guidance accessible during a storage outage.
  const webdav =
    webdavQuery.eligible && !webdavQuery.isError && webdavQuery.data?.enabled
      ? webdavQuery.data
      : null;
  return {
    shippingQuery,
    webdavQuery,
    shipping,
    webdav,
    vaultEnabled,
    enabled: Boolean(shipping || webdav || vaultEnabled),
  };
}

export type WorkspaceTools = ReturnType<typeof useWorkspaceTools>;

export function ToolsWorkspace({ pathname, tools }: { pathname: string; tools: WorkspaceTools }) {
  const { shippingQuery, webdavQuery, shipping, webdav, vaultEnabled } = tools;
  if (pathname === toolPaths.vault) {
    return vaultEnabled ? <VaultPage /> : null;
  }
  if (pathname === toolPaths.webdav) {
    if (!webdav) {
      return unavailable('WebDAV', 'WebDAV 服务尚未启用。', [webdavQuery], tools.enabled);
    }
    return <WebDavPage key={webdavQuery.scope} scope={webdavQuery.scope} settings={webdav} />;
  }
  if (pathname === toolPaths.shippingRates) {
    if (!shipping) {
      return unavailable('运费查询', '运费查询尚未启用。', [shippingQuery], tools.enabled);
    }
    return (
      <main className="min-h-0 flex-1 overflow-auto">
        <div className="workspace-content-width flex flex-col gap-6" data-content-width="page">
          <ShippingRatePage
            key={JSON.stringify([
              shippingQuery.scope,
              shipping.revision,
              shipping.originCountry,
              shipping.originPostalCode,
              shipping.originCity,
              shipping.originStateProvince,
              shipping.availableProviders,
            ])}
            settings={shipping}
          />
        </div>
      </main>
    );
  }
  if (!tools.enabled) {
    return unavailable('工具', '当前没有启用的工具。', [shippingQuery, webdavQuery]);
  }
  return (
    <ToolsPage shipping={shipping} webdavEnabled={Boolean(webdav)} vaultEnabled={vaultEnabled} />
  );
}

function unavailable(
  title: string,
  disabled: string,
  queries: Array<WorkspaceTools['shippingQuery'] | WorkspaceTools['webdavQuery']>,
  canReturn = false,
) {
  if (queries.some((query) => query.eligible && query.isPending)) {
    return <PageLoading label="正在读取功能设置" />;
  }
  const failed = queries.filter((query) => query.eligible && query.isError);
  return (
    <div className="workspace-content-width space-y-3 p-4" data-content-width="settings">
      <h1>{title}</h1>
      <p className="text-muted-foreground">{failed.length ? '暂时无法读取功能配置。' : disabled}</p>
      <div className="flex flex-wrap gap-2">
        {failed.length > 0 && (
          <Button variant="outline" onClick={() => failed.forEach((query) => void query.refetch())}>
            重试
          </Button>
        )}
        {canReturn && (
          <Button variant="outline" onClick={() => navigateTo(workspacePaths.tools)}>
            返回工具
          </Button>
        )}
        <Button variant="outline" onClick={() => navigateTo(workspaceSettingsPath('features'))}>
          前往功能管理
        </Button>
      </div>
    </div>
  );
}
