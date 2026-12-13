import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameFooter, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { canUseLocalNylasEndpoint, readNylasConnection } from '@/services/integrations/nylas';
import { IntegrationBrand } from './IntegrationBrand';
import { IntegrationSetupDialog } from './IntegrationSetupDialog';
import { hasAuthorizedNylasMailbox } from './nylasSetupState';

// Adapted from ReUI settings-13. Keep connection state separate from the UI controls.
export function IntegrationCard({ app }) {
  const { id, name, purpose, homepage: url } = app;
  const [local, setLocal] = useState(null);
  const localSupported = id === 'nylas' && canUseLocalNylasEndpoint();
  const [localState, setLocalState] = useState(() => (localSupported ? 'loading' : null));
  useEffect(() => {
    if (!localSupported) return;
    const controller = new AbortController();
    readNylasConnection(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setLocal(next);
          setLocalState('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLocalState('failed');
      });
    return () => controller.abort();
  }, [localSupported]);
  const nylasAuthorized = localSupported && hasAuthorizedNylasMailbox(local?.configured);
  const status =
    id === 'nylas' && !localSupported
      ? '本机配置'
      : localState === 'loading'
        ? '读取配置中'
        : localState === 'failed'
          ? '状态不可用'
          : nylasAuthorized
            ? '邮箱已授权'
            : local?.managed
              ? local.configured
                ? '待授权邮箱'
                : '服务端未就绪'
              : local?.configured
                ? '应用已配置'
                : '未接入';

  return (
    <Frame role="article" aria-label={name}>
      <FramePanel className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <IntegrationBrand id={id} />
          {url && (
            <Button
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
          <p className="text-sm text-muted-foreground">{purpose}</p>
        </div>
      </FramePanel>
      <FrameFooter className="flex-row flex-wrap items-center justify-between gap-2 p-2">
        <IntegrationSetupDialog
          app={app}
          local={local}
          localState={localState}
          onConfigured={setLocal}
        />
        <div className="flex items-center gap-2">
          <Badge variant="outline">{status}</Badge>
          {(id !== 'nylas' || localState === 'ready') && (
            <Switch
              disabled={!nylasAuthorized}
              readOnly={nylasAuthorized}
              checked={nylasAuthorized}
              aria-label={`启用 ${name}`}
            />
          )}
        </div>
      </FrameFooter>
    </Frame>
  );
}
