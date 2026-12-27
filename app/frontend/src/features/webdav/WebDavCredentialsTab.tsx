import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, KeyRound, MoreHorizontal, Plus, RefreshCw, ShieldBan } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Modal } from '@/components/common/Modal';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { notify } from '@/components/common/notifications';
import type {
  WebDavCredentialDto,
  WebDavCredentialSecretResponse,
  WebDavPermission,
} from '@/services/http-client';
import {
  invalidateWebDavWorkspace,
  webdavApi,
  webdavCredentialsKey,
  webdavFilesKey,
} from '@/services/webdav';
import { webdavErrorMessage } from './webdav-format';

export interface WebDavCredentialsTabProps {
  scope: string;
  canManage: boolean;
}

async function copyText(text: string, successLabel: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify.success({ title: successLabel });
  } catch {
    notify.error({ title: '无法复制到剪贴板，请手动复制。' });
  }
}

export function WebDavCredentialsTab({ scope, canManage }: WebDavCredentialsTabProps) {
  const [createOpen, setCreateOpen] = useState(false);
  const [appName, setAppName] = useState('');
  const [username, setUsername] = useState('');
  const [rootPath, setRootPath] = useState('/');
  const [permission, setPermission] = useState<WebDavPermission>('readwrite');
  const [createDir, setCreateDir] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [revealedSecret, setRevealedSecret] = useState<WebDavCredentialSecretResponse | null>(null);
  const [resetTarget, setResetTarget] = useState<WebDavCredentialDto | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<WebDavCredentialDto | null>(null);
  const [mutating, setMutating] = useState(false);

  const credsQuery = useQuery({
    queryKey: webdavCredentialsKey(scope),
    queryFn: ({ signal }) => webdavApi.listCredentials(signal),
    staleTime: 30_000,
    retry: false,
  });

  const rootFoldersQuery = useQuery({
    queryKey: webdavFilesKey(scope, '/', ''),
    queryFn: ({ signal }) => webdavApi.listFiles('/', undefined, signal),
    enabled: createOpen,
    staleTime: 30_000,
    retry: false,
  });

  const credentials = credsQuery.data?.items ?? [];
  const rootFolders = (rootFoldersQuery.data?.items ?? []).filter((item) => item.kind === 'folder');

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || submitting) return;
    if (!appName.trim()) {
      notify.warning({ title: '请填写应用名称' });
      return;
    }
    setSubmitting(true);
    try {
      const created = await webdavApi.createCredential({
        appName: appName.trim(),
        username: username.trim() || undefined,
        rootPath: rootPath.trim() || '/',
        permission,
        createDirectory: createDir,
      });
      setCreateOpen(false);
      setAppName('');
      setUsername('');
      setRootPath('/');
      setPermission('readwrite');
      setCreateDir(true);
      setRevealedSecret(created);
      await invalidateWebDavWorkspace(scope);
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '创建访问凭据失败') });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmReset() {
    if (!canManage || !resetTarget || mutating) return;
    setMutating(true);
    try {
      const res = await webdavApi.resetCredentialPassword(resetTarget.id);
      setResetTarget(null);
      setRevealedSecret(res);
      await invalidateWebDavWorkspace(scope);
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '重置应用密码失败') });
    } finally {
      setMutating(false);
    }
  }

  async function handleConfirmRevoke() {
    if (!canManage || !revokeTarget || mutating) return;
    setMutating(true);
    try {
      await webdavApi.revokeCredential(revokeTarget.id);
      setRevokeTarget(null);
      await invalidateWebDavWorkspace(scope);
      notify.success({ title: '已撤销访问凭据' });
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '撤销凭据失败') });
    } finally {
      setMutating(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          为 Tampermonkey、Clash Verge Rev、KeePass 等应用生成独立用户名、目录范围与应用密码。
        </p>
        {canManage && (
          <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            创建凭据
          </Button>
        )}
      </div>

      {credsQuery.isError ? (
        <Alert variant="destructive">
          <AlertTitle>未能读取访问凭据</AlertTitle>
          <AlertDescription>
            {webdavErrorMessage(credsQuery.error, '读取凭据列表失败，请重试。')}
          </AlertDescription>
          <AlertAction>
            <Button type="button" size="sm" variant="outline" onClick={() => void credsQuery.refetch()}>
              重试
            </Button>
          </AlertAction>
        </Alert>
      ) : (
        <Frame spacing="default">
          <FramePanel fit className="px-0! py-0!">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead className="pl-4">应用 / 用户名</TableHead>
                  <TableHead>WebDAV 访问地址</TableHead>
                  <TableHead className="w-32">授权目录</TableHead>
                  <TableHead className="w-20">权限</TableHead>
                  <TableHead className="w-32">创建时间</TableHead>
                  <TableHead className="w-32">最近访问</TableHead>
                  <TableHead className="w-20">状态</TableHead>
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {credsQuery.isPending ? (
                  Array.from({ length: 3 }).map((_, idx) => (
                    <TableRow key={idx}>
                      <TableCell className="pl-4">
                        <Skeleton className="h-4 w-32" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-48" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-20" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-12" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-20" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-20" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-12" />
                      </TableCell>
                      <TableCell />
                    </TableRow>
                  ))
                ) : credentials.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={8} className="py-10">
                      <Empty>
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <KeyRound className="size-4" aria-hidden="true" />
                          </EmptyMedia>
                          <EmptyTitle>暂无访问凭据</EmptyTitle>
                          <EmptyDescription>
                            {canManage
                              ? '点击右上角「创建凭据」为同步客户端分配独立的应用密码。'
                              : '请联系管理员为您创建 WebDAV 访问凭据。'}
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    </TableCell>
                  </TableRow>
                ) : (
                  credentials.map((cred) => {
                    const active = cred.status === 'active';
                    return (
                      <TableRow key={cred.id}>
                        <TableCell className="pl-4">
                          <div className="flex items-center gap-2">
                            <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <div className="min-w-0">
                              <div className="truncate font-medium">{cred.appName}</div>
                              <div className="truncate font-mono text-xs text-muted-foreground">
                                {cred.username}
                              </div>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="max-w-56">
                          <div className="flex items-center gap-1.5">
                            <code className="truncate font-mono text-xs text-muted-foreground">
                              {cred.accessUrl}
                            </code>
                            <ActionTooltip
                              label="复制访问地址"
                              trigger={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={`复制 ${cred.appName} 的 WebDAV 地址`}
                                  onClick={() => void copyText(cred.accessUrl, '已复制访问地址')}
                                >
                                  <Copy className="size-3.5" aria-hidden="true" />
                                </Button>
                              }
                            />
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">{cred.displayPath}</TableCell>
                        <TableCell>
                          <Badge variant="outline">
                            {cred.permission === 'readwrite' ? '读写' : '只读'}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          <DateTimeText value={cred.createdAt} mode="compact" />
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {cred.lastUsedAt ? (
                            <DateTimeText value={cred.lastUsedAt} mode="compact" />
                          ) : (
                            '尚未访问'
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge variant={active ? 'success-light' : 'outline'}>
                            {active ? '有效' : '已撤销'}
                          </Badge>
                        </TableCell>
                        <TableCell className="pr-2 text-right">
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              aria-label={`凭据操作 ${cred.appName}`}
                              render={<Button type="button" variant="ghost" size="icon-sm" />}
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </DropdownMenuTrigger>
                            <WorkspaceMenuContent align="end">
                              <WorkspaceMenuItem
                                icon={Copy}
                                label="复制访问地址"
                                onClick={() => void copyText(cred.accessUrl, '已复制访问地址')}
                              />
                              <WorkspaceMenuItem
                                icon={Copy}
                                label="复制用户名"
                                onClick={() => void copyText(cred.username, '已复制用户名')}
                              />
                              {canManage && active && (
                                <>
                                  <DropdownMenuSeparator />
                                  <WorkspaceMenuItem
                                    icon={RefreshCw}
                                    label="重置应用密码"
                                    onClick={() => setResetTarget(cred)}
                                  />
                                  <WorkspaceMenuItem
                                    icon={ShieldBan}
                                    label="撤销凭据"
                                    variant="destructive"
                                    onClick={() => setRevokeTarget(cred)}
                                  />
                                </>
                              )}
                            </WorkspaceMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      )}

      {createOpen && (
        <Modal
          title="创建访问凭据"
          close={() => setCreateOpen(false)}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" form="webdav-create-cred-form" disabled={submitting}>
                {submitting ? '生成中…' : '创建凭据'}
              </Button>
            </div>
          }
        >
          <form id="webdav-create-cred-form" className="space-y-4" onSubmit={handleCreate}>
            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-app" className="text-xs font-medium">
                应用名称
              </label>
              <Input
                id="webdav-cred-app"
                value={appName}
                onChange={(event) => {
                  const nextName = event.target.value;
                  setAppName(nextName);
                  if (rootPath === '/' || rootPath === `/${appName.trim()}`) {
                    const clean = nextName.trim().replace(/[\\/]/g, '');
                    setRootPath(clean ? `/${clean}` : '/');
                  }
                }}
                placeholder="例如：Tampermonkey、Clash Verge、KeePass"
                maxLength={80}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-user" className="text-xs font-medium">
                用户名（选填，留空自动生成）
              </label>
              <Input
                id="webdav-cred-user"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="例如：tampermonkey"
                maxLength={64}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-root" className="text-xs font-medium">
                授权目录
              </label>
              <Input
                id="webdav-cred-root"
                value={rootPath}
                onChange={(event) => setRootPath(event.target.value)}
                placeholder="/Tampermonkey"
                maxLength={256}
              />
              {rootFolders.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Button
                    type="button"
                    size="xs"
                    variant={rootPath === '/' ? 'secondary' : 'outline'}
                    onClick={() => setRootPath('/')}
                  >
                    /
                  </Button>
                  {rootFolders.slice(0, 8).map((folder) => (
                    <Button
                      key={folder.path}
                      type="button"
                      size="xs"
                      variant={rootPath === folder.path ? 'secondary' : 'outline'}
                      onClick={() => setRootPath(folder.path)}
                    >
                      {folder.path}
                    </Button>
                  ))}
                </div>
              )}
              <label className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
                <Checkbox
                  checked={createDir}
                  onCheckedChange={(checked: boolean) => setCreateDir(Boolean(checked))}
                />
                若目录不存在则自动在 R2 中创建
              </label>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">访问权限</label>
              <Select
                value={permission}
                onValueChange={(next: string | null) => {
                  if (next === 'readonly' || next === 'readwrite') setPermission(next);
                }}
              >
                <SelectTrigger className="w-full" aria-label="访问权限">
                  <SelectValue>{permission === 'readwrite' ? '读写' : '只读'}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="readwrite">读写（允许同步写入、移动和删除）</SelectItem>
                    <SelectItem value="readonly">只读（仅允许读取和目录列举）</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </form>
        </Modal>
      )}

      {revealedSecret && (
        <Modal
          title="应用凭据已生成"
          close={() => setRevealedSecret(null)}
          footer={
            <div className="flex justify-end">
              <Button type="button" onClick={() => setRevealedSecret(null)}>
                我已妥善保存
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <Alert variant="warning">
              <AlertTitle>应用密码仅显示这一次</AlertTitle>
              <AlertDescription>
                关闭窗口后服务端不再支持明文查看；若遗失请使用「重置应用密码」。
              </AlertDescription>
            </Alert>

            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">WebDAV 访问地址</div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <code className="truncate font-mono text-xs">
                  {revealedSecret.credential.accessUrl}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="复制 WebDAV 访问地址"
                  onClick={() =>
                    void copyText(revealedSecret.credential.accessUrl, '已复制访问地址')
                  }
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">用户名</div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <code className="truncate font-mono text-xs">
                  {revealedSecret.credential.username}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="复制用户名"
                  onClick={() => void copyText(revealedSecret.credential.username, '已复制用户名')}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">应用密码</div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <code className="truncate font-mono text-xs">{revealedSecret.appPassword}</code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="复制应用密码"
                  onClick={() => void copyText(revealedSecret.appPassword, '已复制应用密码')}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        </Modal>
      )}

      <AlertDialog
        open={Boolean(resetTarget)}
        onOpenChange={(open: boolean) => {
          if (!open && !mutating) setResetTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重置应用密码</AlertDialogTitle>
            <AlertDialogDescription>
              重置「{resetTarget?.appName}」的应用密码后，原有密码将立即失效，已配置的客户端需要更新新密码。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutating}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={mutating} onClick={() => void handleConfirmReset()}>
              {mutating ? '重置中…' : '确认重置'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open: boolean) => {
          if (!open && !mutating) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>撤销访问凭据</AlertDialogTitle>
            <AlertDialogDescription>
              确定撤销「{revokeTarget?.appName}」（{revokeTarget?.username}
              ）？撤销后该凭据将立即失效，已存储的 R2 文件不会被删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutating}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={mutating}
              onClick={() => void handleConfirmRevoke()}
            >
              {mutating ? '撤销中…' : '确认撤销'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
