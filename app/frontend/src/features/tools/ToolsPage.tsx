import { useSyncExternalStore } from 'react';
import { ArrowRight, Calculator, Wrench } from 'lucide-react';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { navigateTo, readLocation, subscribeToPath } from '@/lib/browser-navigation';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { useToolsSettings } from './useToolsSettings';
import { ShippingRatePage } from './ShippingRatePage';

export function ToolsPage() {
  const location = useSyncExternalStore(subscribeToPath, readLocation, readLocation);
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope, getMemoryCacheScope);
  const settings = useToolsSettings();
  const openShipping =
    new URL(location, window.location.origin).searchParams.get('tool') === 'shipping-rates';
  const config = settings.data;

  return (
    <main className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        {settings.isPending ? (
          <>
            <h1 className="text-lg font-medium">工具</h1>
            <Frame spacing="default">
              <FramePanel fit={undefined}>
                <Skeleton className="h-8 w-32" />
                <Skeleton className="mt-3 h-4 w-48" />
              </FramePanel>
            </Frame>
          </>
        ) : settings.isError ? (
          <Frame spacing="default">
            <FramePanel fit={undefined} className="flex flex-col items-start gap-3">
              <p role="alert">无法加载工具设置，请重试。</p>
              <Button variant="outline" onClick={() => void settings.refetch()}>
                重试
              </Button>
            </FramePanel>
          </Frame>
        ) : openShipping && config?.effectiveEnabled ? (
          <ShippingRatePage
            key={JSON.stringify([
              scope,
              config.revision,
              config.originCountry,
              config.originPostalCode,
              config.originCity,
              config.originStateProvince,
              config.availableProviders,
            ])}
            settings={config}
          />
        ) : (
          <>
            <h1 className="text-lg font-medium">工具</h1>
            {config?.effectiveEnabled ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Frame spacing="default">
                  <FramePanel fit={undefined} className="flex flex-col gap-4">
                    <Calculator className="size-6 text-muted-foreground" aria-hidden="true" />
                    <div className="flex flex-col gap-1">
                      <h2 className="font-medium">运费查询</h2>
                      <p className="text-sm text-muted-foreground">
                        一次查询多家运输服务的价格与时效。
                      </p>
                    </div>
                    <div className="flex items-center gap-2" aria-label="可用运输服务">
                      {config.availableProviders.map((provider) => (
                        <ActionTooltip
                          key={provider.providerId}
                          label={provider.carrierName}
                          trigger={
                            <span>
                              <IntegrationBrand id={provider.providerId} compact />
                              <span className="sr-only">{provider.carrierName}</span>
                            </span>
                          }
                        />
                      ))}
                    </div>
                    <Button
                      className="self-start"
                      variant="outline"
                      onClick={() => navigateTo('/app/tools?tool=shipping-rates')}
                    >
                      打开工具 <ArrowRight aria-hidden="true" />
                    </Button>
                  </FramePanel>
                </Frame>
              </div>
            ) : (
              <Frame spacing="default">
                <FramePanel fit={undefined} className="flex flex-col items-center gap-3 py-6">
                  <Wrench className="size-6 text-muted-foreground" aria-hidden="true" />
                  <p className="text-sm text-muted-foreground">暂无已启用的工具。</p>
                  {config?.canManage && (
                    <p className="text-sm text-muted-foreground">
                      请在系统设置的功能区域中启用可用工具。
                    </p>
                  )}
                </FramePanel>
              </Frame>
            )}
          </>
        )}
      </div>
    </main>
  );
}

export default ToolsPage;
