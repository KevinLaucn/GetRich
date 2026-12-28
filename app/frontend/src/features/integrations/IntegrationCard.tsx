import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { Frame, FrameFooter, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import type { IntegrationConnectionStatus } from '@/services/integrations/connection-state';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';

export interface IntegrationCardApp {
  id: string;
  name?: string;
  purpose?: string;
  homepage?: string;
  connectionStatus?: IntegrationConnectionStatus | 'disabled';
}

export interface IntegrationCardProps {
  app: IntegrationCardApp;
  statusDetail?: string;
  statusLabel?: string;
  connectionControls?: ReactNode;
}

interface IntegrationStatusMeta {
  label: string;
  variant: string;
  dotClass: string;
  textClass: string;
  description: string;
}

const integrationStatusMeta: Record<string, IntegrationStatusMeta> = {
  healthy: {
    label: '运行正常',
    variant: 'success-light',
    dotClass: 'bg-success',
    textClass: 'text-success-foreground',
    description: '最近一次连接检测成功',
  },
  unverified: {
    label: '未验证',
    variant: 'warning-light',
    dotClass: 'bg-warning',
    textClass: 'text-warning-foreground',
    description: '尚未确认连接状态',
  },
  auth_expired: {
    label: '授权过期',
    variant: 'warning-light',
    dotClass: 'bg-warning',
    textClass: 'text-warning-foreground',
    description: '需要在服务商处检查授权',
  },
  error: {
    label: '连接异常',
    variant: 'destructive-light',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive-foreground',
    description: 'API 请求失败、网络异常或服务不可用',
  },
  disabled: {
    label: '已停用',
    variant: 'secondary',
    dotClass: 'bg-muted-foreground',
    textClass: 'text-muted-foreground',
    description: '保留连接配置，停止服务调用',
  },
  not_connected: {
    label: '未连接',
    variant: 'outline',
    dotClass: 'bg-muted-foreground',
    textClass: 'text-muted-foreground',
    description: '尚未建立服务连接',
  },
  unimplemented: {
    label: '未接入',
    variant: 'outline',
    dotClass: 'bg-muted-foreground',
    textClass: 'text-muted-foreground',
    description: '该集成能力尚未接入',
  },
};

export function IntegrationCard({ app, statusDetail, statusLabel, connectionControls }: IntegrationCardProps) {
  const { id, name, purpose, homepage: url, connectionStatus = 'not_connected' } = app;
  const meta = integrationStatusMeta[connectionStatus] ?? integrationStatusMeta.not_connected;

  return (
    <Frame
      role="article"
      aria-label={name}
      data-integration-provider={id}
      className={undefined}
      variant={undefined}
      spacing={undefined}
      stacked={undefined}
      dense={undefined}
    >
      <FramePanel fit={undefined} className="flex flex-1 flex-col justify-between gap-4">
        <div className="flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <IntegrationBrand id={id} />
            {url && (
              <Button
                className={undefined}
                variant="ghost"
                size="icon-sm"
                nativeButton={false}
                render={<a href={url} target="_blank" rel="noopener noreferrer" />}
                aria-label={`打开 ${name} 官网（新窗口）`}
              >
                <ExternalLink aria-hidden="true" className="opacity-60" />
              </Button>
            )}
          </div>
          <div className="grid gap-1">
            <h2 className="text-sm font-medium">{name}</h2>
            <small className="text-muted-foreground">{purpose}</small>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-medium ${meta.textClass}`}
          >
            <span className={`size-1.5 rounded-full ${meta.dotClass}`} aria-hidden="true" />
            {statusLabel ?? meta.label}
          </span>
          <small
            className="truncate text-right text-muted-foreground"
            title={statusDetail ?? meta.description}
          >
            {statusDetail ?? meta.description}
          </small>
        </div>
      </FramePanel>
      <FrameFooter className="min-h-12 flex-row flex-wrap items-center justify-between gap-2 p-2">
        {connectionControls ?? <small className="text-muted-foreground">暂未接入</small>}
      </FrameFooter>
    </Frame>
  );
}
