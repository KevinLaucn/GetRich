import { useEffect, useState } from 'react';
import { ArrowDownCircleIcon, RefreshCwIcon } from 'lucide-react';
import brandLogoUrl from '@/assets/brand/getrich-logo-round.png';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import {
  desktopPlatform,
  isDesktopRuntime,
  type UpdateStatusSnapshot,
} from '@/lib/platform';

const OPEN_UPDATE_DIALOG_EVENT = 'getrich:open-desktop-update-dialog';

function hasActionableUpdate(status: UpdateStatusSnapshot | null): boolean {
  if (!status) return false;
  if (status.available) return true;
  return [
    'available',
    'downloading',
    'verifying',
    'ready_to_install',
    'installing',
    'restarting',
  ].includes(status.state);
}

function isNonCancellablePhase(state: UpdateStatusSnapshot['state']): boolean {
  return ['verifying', 'ready_to_install', 'installing', 'restarting'].includes(state);
}

function isActivePhase(state: UpdateStatusSnapshot['state']): boolean {
  return ['downloading', 'verifying', 'ready_to_install', 'installing', 'restarting'].includes(
    state,
  );
}

function useSharedDesktopUpdateStatus(): UpdateStatusSnapshot | null {
  const desktopMode = isDesktopRuntime();
  const [status, setStatus] = useState<UpdateStatusSnapshot | null>(null);

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;
    const unlisten = desktopPlatform.onUpdateStatus((next) => {
      if (active) setStatus(next);
    });
    void desktopPlatform
      .getUpdateStatus()
      .then((snap) => {
        if (active) setStatus(snap);
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten();
    };
  }, [desktopMode]);

  return status;
}

export function openDesktopUpdateDialog(): void {
  window.dispatchEvent(new CustomEvent(OPEN_UPDATE_DIALOG_EVENT));
}

export function DesktopUpdateFooterButton({ className }: { className?: string }) {
  const desktopMode = isDesktopRuntime();
  const status = useSharedDesktopUpdateStatus();

  if (!desktopMode || !hasActionableUpdate(status)) {
    return null;
  }

  const version = status?.available?.version;
  const active = status ? isActivePhase(status.state) : false;
  const label = active
    ? `正在更新${version ? ` v${version}` : ''}`
    : `发现新版本${version ? ` v${version}` : ''}`;

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={openDesktopUpdateDialog}
      className={`${className ?? ''} relative`}
    >
      {active ? (
        <RefreshCwIcon className="size-4.5 animate-spin" aria-hidden="true" />
      ) : (
        <ArrowDownCircleIcon className="size-4.5" aria-hidden="true" />
      )}
      <span
        aria-hidden="true"
        className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary"
      />
    </Button>
  );
}

export function DesktopUpdateDialog() {
  const desktopMode = isDesktopRuntime();
  const [status, setStatus] = useState<UpdateStatusSnapshot | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;

    const unlisten = desktopPlatform.onUpdateStatus((next) => {
      if (active) setStatus(next);
    });

    const onOpenRequest = () => {
      setOpen(true);
      void desktopPlatform
        .getUpdateStatus()
        .then((snap) => {
          if (active) setStatus(snap);
        })
        .catch(() => {});
    };
    window.addEventListener(OPEN_UPDATE_DIALOG_EVENT, onOpenRequest);

    async function initAndCheck() {
      try {
        const boot = await desktopPlatform.bootstrapState();
        if (!active) return;
        setStatus(boot.updateStatus);
        if (!boot.settings.autoCheckUpdates) return;
        const checked = await desktopPlatform.checkUpdates();
        if (!active) return;
        setStatus(checked);
        if (
          checked.state === 'available' &&
          checked.available &&
          boot.settings.ignoredUpdateVersion !== checked.available.version
        ) {
          setOpen(true);
        }
      } catch {
        // Silent fail on startup background check
      }
    }

    void initAndCheck();
    const timer = window.setInterval(() => {
      void Promise.all([desktopPlatform.getSettings(), desktopPlatform.checkUpdates()])
        .then(([settings, checked]) => {
          if (!active) return;
          setStatus(checked);
          if (
            checked.state === 'available' &&
            checked.available &&
            settings.ignoredUpdateVersion !== checked.available.version
          ) {
            setOpen(true);
          }
        })
        .catch(() => {});
    }, 60 * 60 * 1000);

    return () => {
      active = false;
      unlisten();
      window.removeEventListener(OPEN_UPDATE_DIALOG_EVENT, onOpenRequest);
      window.clearInterval(timer);
    };
  }, [desktopMode]);

  useEffect(() => {
    if (!desktopMode || !status || !isActivePhase(status.state)) return;
    const poller = window.setInterval(() => {
      void desktopPlatform
        .getUpdateStatus()
        .then((snap) => setStatus(snap))
        .catch(() => {});
    }, 600);
    return () => window.clearInterval(poller);
  }, [desktopMode, status?.state]);

  if (!desktopMode || !status) return null;

  const isDownloading = status.state === 'downloading';
  const isLocked = isNonCancellablePhase(status.state);
  const isProgressView = isDownloading || isLocked;
  const hasKnownTotal = Boolean(status.totalBytes && status.totalBytes > 0);
  const progressPct =
    hasKnownTotal && status.totalBytes
      ? Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100))
      : 0;

  const stageLabel = (() => {
    switch (status.state) {
      case 'downloading':
        return '下载更新';
      case 'verifying':
        return '校验更新包';
      case 'ready_to_install':
        return '准备覆盖安装';
      case 'installing':
        return '正在安装';
      case 'restarting':
        return '正在重启';
      default:
        return '检查更新';
    }
  })();

  const targetVersion = status.available?.version;
  const releaseNotes = status.available?.releaseNotes?.trim() || '性能优化与已知问题修复';

  async function startUpdate(): Promise<void> {
    try {
      const next = await desktopPlatform.downloadAndInstallUpdate();
      setStatus(next);
    } catch (err) {
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              state: 'failed',
              error: err instanceof Error ? err.message : '更新下载失败，请稍后重试。',
            }
          : prev,
      );
    }
  }

  async function remindLater(): Promise<void> {
    if (status?.available) {
      try {
        const settings = await desktopPlatform.getSettings();
        await desktopPlatform.saveSettings({
          ...settings,
          ignoredUpdateVersion: status.available.version,
        });
      } catch {
        // Ignore persistence failure when snoozing prompt
      }
    }
    setOpen(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen: boolean) => {
        if (!nextOpen && isLocked) return;
        setOpen(nextOpen);
      }}
    >
      <DialogContent
        showCloseButton={!isLocked}
        className="sm:max-w-[380px] rounded-[var(--radius-xl)] border-border/80 bg-background p-6 shadow-lg"
      >
        <DialogHeader className="items-center text-center">
          <img
            src={brandLogoUrl}
            alt="搞钱办"
            className="mb-2 size-11 rounded-2xl object-cover shadow-xs"
          />
          <DialogTitle className="text-base font-semibold text-foreground">
            {isProgressView ? '正在更新搞钱办' : '发现新版本'}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {isProgressView
              ? `${stageLabel}${targetVersion ? ` v${targetVersion}` : ''}`
              : `v${status.currentVersion}${targetVersion ? ` → v${targetVersion}` : ''}`}
          </DialogDescription>
        </DialogHeader>

        {isProgressView ? (
          <div className="mt-2 grid gap-4">
            <div className="grid gap-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{stageLabel}</span>
                <span>{isDownloading && hasKnownTotal ? `${progressPct}%` : '处理中…'}</span>
              </div>
              <Progress
                value={isDownloading && hasKnownTotal ? progressPct : undefined}
                className={isDownloading && hasKnownTotal ? 'h-2' : 'h-2 animate-pulse'}
              />
              <p className="text-center text-xs text-muted-foreground">更新完成后将自动重启</p>
            </div>

            {isDownloading && (
              <Button
                type="button"
                variant="outline"
                radius="lg"
                className="w-full"
                onClick={() => setOpen(false)}
              >
                后台下载
              </Button>
            )}
          </div>
        ) : (
          <div className="mt-1 grid gap-4">
            <div className="border-t border-border/80 pt-3 text-center">
              <div className="mb-1.5 text-xs font-medium text-foreground">更新内容</div>
              <div className="max-h-32 overflow-y-auto text-xs leading-5 whitespace-pre-wrap text-muted-foreground">
                {releaseNotes}
              </div>
            </div>

            {status.state === 'failed' && status.error && (
              <p role="alert" className="text-center text-xs text-destructive">
                {status.error}
              </p>
            )}

            <div className="grid gap-2">
              <Button
                type="button"
                radius="lg"
                className="w-full"
                disabled={!targetVersion}
                onClick={() => void startUpdate()}
              >
                {status.state === 'failed' ? '重试更新' : '立即更新'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                radius="lg"
                className="w-full text-muted-foreground"
                onClick={() => void remindLater()}
              >
                稍后更新
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
