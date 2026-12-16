import { useEffect, useState } from 'react';
import { RefreshCwIcon, RotateCcwIcon } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import {
  desktopPlatform,
  isDesktopRuntime,
  type UpdateStatusSnapshot,
} from '@/lib/platform';

export function DesktopUpdateDialog() {
  const desktopMode = isDesktopRuntime();
  const [status, setStatus] = useState<UpdateStatusSnapshot | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;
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
      void desktopPlatform.checkUpdates().then((checked) => {
        if (!active) return;
        setStatus(checked);
        if (checked.state === 'available' && checked.available) {
          setOpen(true);
        }
      }).catch(() => {});
    }, 60 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [desktopMode]);

  if (!desktopMode || !status) return null;

  const progressPct =
    status.totalBytes && status.totalBytes > 0
      ? Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100))
      : 0;

  async function startDownload(): Promise<void> {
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
        // Ignore
      }
    }
    setOpen(false);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            发现新版本
            {status.available && <Badge variant="outline">v{status.available.version}</Badge>}
          </DialogTitle>
          <DialogDescription>
            当前版本 v{status.currentVersion}，可在线下载并静默覆盖安装，保留全部本地数据与设置。
          </DialogDescription>
        </DialogHeader>

        {status.available?.releaseNotes && (
          <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap text-muted-foreground">
            {status.available.releaseNotes}
          </div>
        )}

        {(status.state === 'downloading' || status.state === 'verifying') && (
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{status.state === 'verifying' ? '正在校验数字签名…' : '正在后台下载更新…'}</span>
              <span>{progressPct}%</span>
            </div>
            <Progress value={progressPct} />
          </div>
        )}

        {status.state === 'failed' && status.error && (
          <p role="alert" className="text-xs text-destructive">
            {status.error}
          </p>
        )}

        <DialogFooter className="gap-2">
          {status.state === 'ready_to_install' ? (
            <>
              <Button variant="outline" onClick={() => setOpen(false)}>
                稍后重启
              </Button>
              <Button onClick={() => void desktopPlatform.restartApp()}>
                <RotateCcwIcon className="mr-1.5 size-3.5" />
                重启并应用更新
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={status.state === 'downloading' || status.state === 'verifying'}
                onClick={() => void remindLater()}
              >
                稍后提醒
              </Button>
              <Button
                disabled={status.state === 'downloading' || status.state === 'verifying'}
                onClick={() => void startDownload()}
              >
                <RefreshCwIcon className="mr-1.5 size-3.5" />
                {status.state === 'failed' ? '重试更新' : '立即更新'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
