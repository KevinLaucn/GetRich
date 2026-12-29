import { useId } from 'react';
import { ArrowRight, Database } from 'lucide-react';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { toolPaths } from '@/config/page-paths';
import type { ToolsSettingsResponse } from '@/generated/api/types.gen';
import { navigateTo } from '@/lib/browser-navigation';

function ShippingRouteArtwork() {
  const gradientId = useId();
  return (
    <div
      className="pointer-events-none absolute top-1/2 right-1 grid h-26 w-[44%] -translate-y-1/2 place-items-center text-(--color-tool-route-grid)"
      aria-hidden="true"
    >
      <svg className="size-full overflow-visible" viewBox="0 0 158 104" fill="none">
        <defs>
          <linearGradient id={gradientId} x1="0" x2="1">
            <stop stopColor="var(--color-tool-route-start)" />
            <stop offset="1" stopColor="var(--color-tool-route-end)" />
          </linearGradient>
        </defs>
        <path
          d="M6 18h146M6 40h146M6 62h146M6 84h146M23 4v96M45 4v96M67 4v96M89 4v96M111 4v96M133 4v96"
          stroke="currentColor"
          strokeOpacity="0.07"
          strokeWidth="1"
        />
        <path
          d="M26 77h37c11 0 13-8 13-15V36c0-8 6-14 14-14h42"
          stroke={`url(#${gradientId})`}
          strokeWidth="1.65"
          strokeDasharray="3.3 5"
          strokeLinecap="round"
        />
        <circle
          cx="26"
          cy="77"
          r="10"
          fill="var(--color-tool-route-node-fill)"
          stroke="var(--color-tool-route-ring-start)"
          strokeWidth="1"
        />
        <circle cx="26" cy="77" r="3.5" fill="var(--color-tool-route-dot)" />
        <circle
          cx="132"
          cy="22"
          r="11"
          fill="var(--color-tool-route-node-fill)"
          stroke="var(--color-tool-route-ring-end)"
          strokeWidth="1"
        />
        <path
          d="M127 22l4 4 6-8"
          stroke="var(--color-tool-route-check)"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <g transform="translate(71 42)">
          <rect
            x="-10"
            y="-10"
            width="28"
            height="28"
            rx="8"
            fill="var(--color-tool-route-node-tile)"
            stroke="var(--color-tool-route-node-border)"
            strokeWidth="1"
          />
          <path
            d="M-4-1h12v9H-4zM8 3h5l3 3v2H8M0 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM11 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"
            stroke="var(--color-tool-route-ink)"
            strokeWidth="1.25"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </g>
      </svg>
    </div>
  );
}

function WebDavRouteArtwork() {
  return (
    <div
      className="pointer-events-none absolute top-1/2 right-1 grid h-26 w-[44%] -translate-y-1/2 place-items-center text-(--color-tool-route-grid)"
      aria-hidden="true"
    >
      <svg className="size-full overflow-visible" viewBox="0 0 158 104" fill="none">
        <path
          d="M6 18h146M6 40h146M6 62h146M6 84h146M23 4v96M45 4v96M67 4v96M89 4v96M111 4v96M133 4v96"
          stroke="currentColor"
          strokeOpacity="0.07"
          strokeWidth="1"
        />
        <path
          d="M36 72H59Q76 72 76 56V38Q76 26 93 26H121"
          stroke="var(--color-tool-route-dot)"
          strokeWidth="1.65"
          strokeDasharray="3.3 5"
          strokeLinecap="round"
        />
        <g transform="translate(29 73)">
          <rect
            x="-14"
            y="-14"
            width="28"
            height="28"
            rx="8"
            fill="var(--color-tool-route-node-tile)"
            stroke="var(--color-tool-route-node-border)"
            strokeWidth="1"
          />
          <path
            d="M-7-5h5l2 3h7v8H-7z"
            stroke="var(--color-tool-route-ink)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
        <g transform="translate(128 26)">
          <rect
            x="-14"
            y="-14"
            width="28"
            height="28"
            rx="8"
            fill="var(--color-tool-route-node-tile)"
            stroke="var(--color-tool-route-node-border)"
            strokeWidth="1"
          />
          <path
            d="M-8 2a4 4 0 0 1 4-4 5 5 0 0 1 9-1 3.5 3.5 0 0 1 0 7H-5a3 3 0 0 1-3-2z"
            stroke="var(--color-tool-route-ink)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
        <g transform="translate(76 49)">
          <circle
            r="14"
            fill="var(--color-tool-route-node-fill)"
            stroke="var(--color-tool-route-tile-edge)"
            strokeWidth="1"
          />
          <path
            d="M-7-1a7 7 0 0 1 12-5l2 2M7-8v4H3M7 1A7 7 0 0 1-5 6l-2-2M-7 8V4h4"
            stroke="var(--color-tool-route-ink)"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </svg>
    </div>
  );
}

export function ToolsPage({
  shipping,
  webdavEnabled,
}: {
  shipping: ToolsSettingsResponse | null;
  webdavEnabled: boolean;
}) {
  return (
    <main className="min-h-0 flex-1 overflow-auto">
      <div className="workspace-content-width flex flex-col gap-6" data-content-width="page">
        <h1 className="text-xl font-semibold tracking-tight">工具</h1>
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          {shipping && (
            <Frame
              spacing="default"
              className="group cursor-pointer transition-colors hover:border-ring"
              onClick={() => navigateTo(toolPaths.shippingRates)}
            >
              <FramePanel fit={undefined} className="flex flex-col p-0!">
                <div className="relative flex min-h-29 flex-col justify-center overflow-hidden bg-[linear-gradient(115deg,var(--card)_13%,var(--color-tool-route-wash)_100%)] px-4.5 py-4">
                  <div className="relative z-10 max-w-[56%]">
                    <h2 className="text-base font-semibold tracking-tight">运费查询</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      比较多家物流运费与时效
                    </p>
                  </div>
                  <ShippingRouteArtwork />
                </div>
                <div className="flex min-h-10 items-center justify-between gap-2 border-t border-border px-3.5 py-2">
                  <div className="flex items-center gap-1.5" aria-label="可用运输服务">
                    {shipping.availableProviders.map((provider) => {
                      const isFedex = provider.providerId === 'fedex';
                      const isYuntu = provider.providerId === 'yuntu';
                      return (
                        <ActionTooltip
                          key={provider.providerId}
                          label={provider.carrierName}
                          trigger={
                            <span
                              aria-label={provider.carrierName}
                              className={
                                isFedex
                                  ? 'inline-flex h-6 w-9 items-center justify-center overflow-hidden rounded-md border border-border bg-(--color-tool-provider-bg) px-1'
                                  : isYuntu
                                    ? 'inline-flex size-6 items-center justify-center overflow-hidden rounded-md border border-border bg-(--color-tool-yuntu-bg) px-1 text-(--color-tool-yuntu-ink)'
                                    : 'inline-flex size-6 items-center justify-center overflow-hidden rounded-md border border-border bg-(--color-tool-provider-bg) p-0.5'
                              }
                            >
                              <IntegrationBrand id={provider.providerId} compact />
                              <span className="sr-only">{provider.carrierName}</span>
                            </span>
                          }
                        />
                      );
                    })}
                  </div>
                  <Button
                    type="button"
                    aria-label="打开运费查询"
                    variant="link"
                    size="xs"
                    className="ml-auto h-auto shrink-0 gap-1.5 p-0 text-xs font-medium text-(--color-tool-link) hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      navigateTo(toolPaths.shippingRates);
                    }}
                  >
                    打开工具{' '}
                    <ArrowRight
                      className="size-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </Button>
                </div>
              </FramePanel>
            </Frame>
          )}

          {webdavEnabled && (
            <Frame
              spacing="default"
              className="group cursor-pointer transition-colors hover:border-ring"
              onClick={() => navigateTo(toolPaths.webdav)}
            >
              <FramePanel fit={undefined} className="flex flex-col p-0!">
                <div className="relative flex min-h-29 flex-col justify-center overflow-hidden bg-[linear-gradient(115deg,var(--card)_13%,var(--color-tool-route-wash)_100%)] px-4.5 py-4">
                  <div className="relative z-10 max-w-[56%]">
                    <h2 className="text-base font-semibold tracking-tight">WebDAV</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      远程文件同步与备份
                    </p>
                  </div>
                  <WebDavRouteArtwork />
                </div>
                <div className="flex min-h-10 items-center justify-between gap-2 border-t border-border px-3.5 py-2">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      className="inline-flex size-6 items-center justify-center rounded-md border border-border bg-card text-(--color-tool-storage-ink)"
                      aria-hidden="true"
                    >
                      <Database className="size-3.5" aria-hidden="true" />
                    </span>
                    <span>R2 私有存储</span>
                  </div>
                  <Button
                    type="button"
                    aria-label="打开 WebDAV"
                    variant="link"
                    size="xs"
                    className="ml-auto h-auto shrink-0 gap-1.5 p-0 text-xs font-medium text-(--color-tool-link) hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      navigateTo(toolPaths.webdav);
                    }}
                  >
                    打开工具{' '}
                    <ArrowRight
                      className="size-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </Button>
                </div>
              </FramePanel>
            </Frame>
          )}
        </div>
      </div>
    </main>
  );
}

export default ToolsPage;
