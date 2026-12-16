import { useEffect, useRef, useState } from 'react';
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
import { Spinner } from '@/components/ui/spinner';
import {
  desktopPlatform,
  isDesktopRuntime,
  type UpdateStatusSnapshot,
} from '@/lib/platform';

const OPEN_UPDATE_DIALOG_EVENT = 'getrich:open-desktop-update-dialog';

function hasActionableUpdate(status: UpdateStatusSnapshot | null): boolean {
  if (!status) return false;
  if (status.state === 'failed' && status.available) return true;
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
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;

    const unlisten = desktopPlatform.onUpdateStatus((next) => {
      if (active) setStatus(next);
    });

    const onOpenRequest = () => {
      setRequestError(null);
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
      void desktopPlatform.getSettings()
        .then(async (settings) => {
          if (!active || !settings.autoCheckUpdates) return;
          const checked = await desktopPlatform.checkUpdates();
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

  // The native coordinator emits every transition and byte count. Do not poll
  // over those events: an older poll response can visually roll progress back.
  if (!desktopMode || !status) return null;

  const isDownloading = status.state === 'downloading';
  const isChecking = status.state === 'checking';
  const isLocked = isNonCancellablePhase(status.state);
  const isProgressView = isActivePhase(status.state);
  const isFailed = status.state === 'failed' || Boolean(requestError);
  const hasKnownTotal = Boolean(status.totalBytes && status.totalBytes > 0);
  const progressPct =
    hasKnownTotal && status.totalBytes
      ? Math.max(0, Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100)))
      : 0;

  const stageLabel = (() => {
    switch (status.state) {
      case 'downloading':
        return '正在下载更新';
      case 'verifying':
        return '正在校验更新包';
      case 'ready_to_install':
        return '正在准备安装';
      case 'installing':
        return '正在安装更新';
      case 'restarting':
        return '正在重启搞钱办';
      default:
        return '正在检查更新';
    }
  })();

  const targetVersion = hasActionableUpdate(status) ? status.available?.version : undefined;
  const releaseNotes = targetVersion ? status.available?.releaseNotes?.trim() : undefined;
  const upToDate = status.state === 'up_to_date' || status.state === 'completed';
  const title = isProgressView
    ? '正在更新搞钱办'
    : isChecking
      ? '正在检查更新'
      : isFailed
        ? '更新未完成'
        : targetVersion
          ? '发现新版本'
          : upToDate
            ? '已是最新版本'
            : '检查更新';

  async function requestUpdate(checkOnly: boolean): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setRequestError(null);
    try {
      const next = checkOnly
        ? await desktopPlatform.checkUpdates()
        : await desktopPlatform.downloadAndInstallUpdate();
      setStatus(next);
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : '更新失败，请稍后重试。');
      // Preserve the coordinator's real state if it is already working.
      const snapshot = await desktopPlatform.getUpdateStatus().catch(() => null);
      if (snapshot) setStatus(snapshot);
    } finally {
      inFlight.current = false;
      setPending(false);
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
        className="gap-5 sm:max-w-[380px] rounded-xl [background:var(--shell-page-background)] px-8 py-7 shadow-lg"
      >
        <DialogHeader className="items-center gap-1.5 text-center">
          <img
            src={brandLogoUrl}
            alt="搞钱办"
            className="mb-2 size-16 object-contain"
          />
          <DialogTitle className="text-lg font-semibold text-foreground">{title}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            全域运营平台 · {isProgressView && targetVersion
              ? `v${targetVersion}`
              : `v${status.currentVersion}${targetVersion ? ` → v${targetVersion}` : ''}`}
          </DialogDescription>
        </DialogHeader>

        {isProgressView || isChecking ? (
          <div className="grid gap-4" aria-live="polite">
            <div className="grid gap-2.5">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{stageLabel}</span>
                {isDownloading && hasKnownTotal ? (
                  <span className="tabular-nums">{progressPct}%</span>
                ) : (
                  <Spinner aria-label={stageLabel} />
                )}
              </div>
              {isDownloading && hasKnownTotal && (
                <Progress
                  aria-label="下载更新进度"
                  value={progressPct}
                  className="[&_[data-slot=progress-track]]:h-2 [&_[data-slot=progress-indicator]]:[background:var(--surface-progress-theme-fill)]"
                />
              )}
              {isProgressView && (
                <p className="text-center text-xs text-muted-foreground">更新完成后将自动重启</p>
              )}
            </div>

            {isDownloading && (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => setOpen(false)}
              >
                后台下载
              </Button>
            )}
          </div>
        ) : (
          <div className="grid gap-3.5">
            {releaseNotes && (
              <div className="rounded-lg border border-border/70 bg-card/70 p-3">
                <div className="mb-1.5 text-xs font-medium text-foreground">更新内容</div>
                <div className="max-h-32 overflow-y-auto text-xs leading-5 whitespace-pre-wrap break-words text-muted-foreground">
                  {releaseNotes}
                </div>
              </div>
            )}

            {isFailed && (
              <p role="alert" className="text-xs text-destructive break-words">
                {requestError || status.error || '更新未完成，请稍后重试。'}
              </p>
            )}

            <div className="grid gap-1.5">
              <Button
                type="button"
                size="lg"
                className="w-full"
                disabled={pending}
                onClick={() => upToDate && !isFailed
                  ? setOpen(false)
                  : void requestUpdate(!targetVersion)}
              >
                {pending && <Spinner aria-label="处理中" />}
                {upToDate && !isFailed
                  ? '完成'
                  : targetVersion
                    ? isFailed ? '重试更新' : '立即更新'
                    : isFailed ? '重新检查' : '检查更新'}
              </Button>
              {targetVersion && (
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full text-muted-foreground"
                  disabled={pending}
                  onClick={() => void remindLater()}
                >
                  稍后更新
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
