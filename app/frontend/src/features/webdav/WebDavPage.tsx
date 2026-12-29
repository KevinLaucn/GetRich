import { useState } from 'react';
import { Activity, ArrowLeft, ArrowUpRight, Copy, Folder, KeyRound, Link2 } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  WorkspaceTab,
  WorkspaceTabList,
  WorkspaceTabPanel,
  WorkspaceTabs,
} from '@/components/common/WorkspaceTabs';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import type { WebDavSettingsResponse } from '@/services/http-client';
import { WebDavActivityTab } from './WebDavActivityTab';
import { WebDavCredentialsTab } from './WebDavCredentialsTab';
import { WebDavFilesTab } from './WebDavFilesTab';
import { formatWebDavBytes } from './webdav-format';

export interface WebDavPageProps {
  scope: string;
  settings: WebDavSettingsResponse;
}

export function WebDavPage({ scope, settings }: WebDavPageProps) {
  const [tab, setTab] = useState<'files' | 'credentials' | 'activity'>('files');
  const [currentPath, setCurrentPath] = useState('/');
  const [guideOpen, setGuideOpen] = useState(false);

  const storageHealthy = settings.storageState === 'healthy';
  const usagePct =
    settings.quotaBytes > 0
      ? Math.min(100, Math.round((settings.usedBytes / settings.quotaBytes) * 100))
      : 0;

  async function copyServiceUrl() {
    try {
      await navigator.clipboard.writeText(settings.serviceUrl);
      notify.success({ title: '已复制 WebDAV 服务地址' });
    } catch {
      notify.error({ title: '复制失败，请手动复制地址。' });
    }
  }

  return (
    <main className="min-h-0 flex-1 overflow-auto">
      <div className="workspace-content-width flex flex-col gap-6" data-content-width="page">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="icon"
              aria-label="返回工具"
              onClick={() => navigateTo(workspacePaths.tools)}
            >
              <ArrowLeft aria-hidden="true" />
            </Button>
            <h1 className="text-lg font-medium">WebDAV</h1>
          </div>
          <Badge variant={storageHealthy ? 'success-light' : 'destructive-light'}>
            {storageHealthy
              ? '服务运行中'
              : settings.storageState === 'not_configured'
                ? 'R2 未配置'
                : '存储异常'}
          </Badge>
        </header>

        {!storageHealthy && (
          <Alert variant="destructive">
            <AlertTitle>WebDAV 存储状态异常</AlertTitle>
            <AlertDescription>
              {settings.storageMessage ||
                'Cloudflare R2 存储连接异常，请检查环境变量配置及存储桶权限。'}
            </AlertDescription>
          </Alert>
        )}

        <Frame spacing="default">
          <FrameHeader className="flex-row items-center justify-between gap-2">
            <FrameTitle className="flex items-center gap-2">
              <Link2 className="size-4 text-muted-foreground" aria-hidden="true" />
              连接信息
            </FrameTitle>
            <Button type="button" variant="ghost" size="sm" onClick={() => setGuideOpen(true)}>
              连接指南
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Button>
          </FrameHeader>
          <FramePanel fit>
            <div className="flex flex-col gap-5 @2xl:flex-row @2xl:items-center">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="text-xs text-muted-foreground">WebDAV 服务地址</div>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-1.5">
                  <code className="truncate font-mono text-xs">{settings.serviceUrl}</code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="复制 WebDAV 服务地址"
                    onClick={() => void copyServiceUrl()}
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>

              <div className="space-y-2 sm:w-56 sm:border-l sm:border-border sm:pl-5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs text-muted-foreground">存储空间</span>
                  <span className="text-xs tabular-nums">
                    <span className="font-medium text-foreground">
                      {formatWebDavBytes(settings.usedBytes)}
                    </span>
                    <span className="text-muted-foreground">
                      {' '}
                      / {formatWebDavBytes(settings.quotaBytes)}
                    </span>
                  </span>
                </div>
                <Progress value={usagePct} />
              </div>
            </div>
          </FramePanel>
        </Frame>

        <WorkspaceTabs
          value={tab}
          onValueChange={(next: string) => {
            if (next === 'files' || next === 'credentials' || next === 'activity') {
              setTab(next);
            }
          }}
        >
          <WorkspaceTabList className="h-auto max-w-full flex-wrap justify-start" density="comfortable">
            <WorkspaceTab value="files" className="gap-1.5">
              <Folder className="hidden size-3.5 @xs:block" aria-hidden="true" />
              文件管理
            </WorkspaceTab>
            <WorkspaceTab value="credentials" className="gap-1.5">
              <KeyRound className="hidden size-3.5 @xs:block" aria-hidden="true" />
              访问凭据
            </WorkspaceTab>
            <WorkspaceTab value="activity" className="gap-1.5">
              <Activity className="hidden size-3.5 @xs:block" aria-hidden="true" />
              活动记录
            </WorkspaceTab>
          </WorkspaceTabList>

          <WorkspaceTabPanel value="files" className="pt-4">
            <WebDavFilesTab
              scope={scope}
              canManage={settings.canManage}
              storageHealthy={storageHealthy}
              currentPath={currentPath}
              onPathChange={setCurrentPath}
            />
          </WorkspaceTabPanel>

          <WorkspaceTabPanel value="credentials" className="pt-4">
            <WebDavCredentialsTab scope={scope} canManage={settings.canManage} />
          </WorkspaceTabPanel>

          <WorkspaceTabPanel value="activity" className="pt-4">
            <WebDavActivityTab scope={scope} />
          </WorkspaceTabPanel>
        </WorkspaceTabs>
      </div>

      {guideOpen && (
        <Modal
          title="连接 WebDAV"
          close={() => setGuideOpen(false)}
          footer={
            <div className="flex justify-end">
              <Button type="button" onClick={() => setGuideOpen(false)}>
                关闭
              </Button>
            </div>
          }
        >
          <div className="space-y-4 text-sm">
            <p className="text-muted-foreground">
              在 Tampermonkey、Clash Verge Rev、KeePass 或其他支持标准 WebDAV 协议的应用中启用
              WebDAV 同步，填写对应凭据的目录地址、用户名与独立应用密码。
            </p>
            <div className="space-y-1.5">
              <div className="text-xs font-medium">服务根地址</div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <code className="truncate font-mono text-xs">{settings.serviceUrl}</code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="复制服务根地址"
                  onClick={() => void copyServiceUrl()}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
            <div className="space-y-1.5 text-xs text-muted-foreground">
              <p>1. 先切换到「访问凭据」选项卡，为目标应用创建独立凭据并限定其授权目录。</p>
              <p>2. 必须使用生成的独立应用密码进行 HTTP Basic 认证，请勿输入搞钱办登录密码。</p>
              <p>3. 生产环境请始终通过 HTTPS 协议连接，确保传输安全。</p>
            </div>
          </div>
        </Modal>
      )}
    </main>
  );
}

export default WebDavPage;
