import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { DialogFooter } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { requestCredentialPassword } from '@/components/common/CredentialStepUpDialog';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import type {
  WebDavCredentialDto,
  WebDavCredentialListResponse,
  WebDavCredentialSecretResponse,
  WebDavPermission,
} from '@/services/http-client';
import {
  invalidateWebDavWorkspace,
  webdavApi,
  webdavCredentialsKey,
  webdavFilesKey,
} from '@/services/webdav';
import { copyWebDavPassword } from '@/services/webdav-password';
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
    notify.error({ title: '复制失败，请允许访问剪贴板后重试。' });
  }
}

export function WebDavCredentialsTab({ scope, canManage }: WebDavCredentialsTabProps) {
  const queryClient = useQueryClient();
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
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const pendingCopy = useRef<{ controller: AbortController; generation: number } | null>(null);
  const secretSession = useRef(0);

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

  useLayoutEffect(() => {
    const clearSecrets = () => {
      ++secretSession.current;
      pendingCopy.current?.controller.abort();
      pendingCopy.current = null;
      setCopyingId(null);
      setRevealedSecret(null);
    };
    const hide = () => { if (document.hidden) clearSecrets(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', clearSecrets);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', clearSecrets);
      clearSecrets();
    };
  }, [scope, canManage]);

  useLayoutEffect(() => {
    if (!revealedSecret) return;
    const timer = window.setTimeout(() => setRevealedSecret(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [revealedSecret]);

  useLayoutEffect(() => {
    const items = credsQuery.data?.items;
    if (copyingId && pendingCopy.current) {
      const current = items?.find((row) => row.id === copyingId);
      if (!current?.passwordAvailable || current.status !== 'active' ||
          current.generation !== pendingCopy.current.generation) {
        pendingCopy.current.controller.abort();
      }
    }
    if (revealedSecret) {
      const current = items?.find((row) => row.id === revealedSecret.credential.id);
      // The old list may still be displayed until the post-reset refetch finishes.
      if (current && (current.status !== 'active' || current.generation > revealedSecret.credential.generation)) {
        setRevealedSecret(null);
      }
    }
  }, [credsQuery.data, copyingId, revealedSecret]);

  async function handleCopyPassword(credential: WebDavCredentialDto) {
    if (!canManage || pendingCopy.current || !credential.passwordAvailable) return;
    if (!globalThis.isSecureContext || !navigator.clipboard?.writeText) {
      notify.error({ title: '请通过 HTTPS 打开后台并允许访问剪贴板。' });
      return;
    }
    const controller = new AbortController();
    pendingCopy.current = { controller, generation: credential.generation };
    setCopyingId(credential.id);
    try {
      await copyWebDavPassword({
        credential,
        signal: controller.signal,
        currentCredential: () => {
          if (document.hidden || getMemoryCacheScope() !== scope) return;
          return queryClient.getQueryData<WebDavCredentialListResponse>(webdavCredentialsKey(scope))
            ?.items.find((row) => row.id === credential.id);
        },
        requestPassword: requestCredentialPassword,
        revealPassword: webdavApi.revealCredentialPassword,
        copy: (value) => copyText(value, '已复制应用密码'),
      });
    } catch (error) {
      if (controller.signal.aborted || document.hidden || getMemoryCacheScope() !== scope) return;
      const code = (error as { code?: string })?.code;
      if (code === 'credential_changed' || code === 'credential_revoked' || code === 'password_not_saved') {
        void credsQuery.refetch();
      }
      notify.error({ title: webdavErrorMessage(error, '无法复制应用密码，请稍后重试。') });
    } finally {
      if (pendingCopy.current?.controller === controller) {
        pendingCopy.current = null;
        setCopyingId(null);
      }
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || submitting) return;
    if (!appName.trim()) {
      notify.warning({ title: '请填写应用名称' });
      return;
    }
    const session = secretSession.current;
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
      if (session === secretSession.current && !document.hidden && scope === getMemoryCacheScope()) {
        setRevealedSecret(created);
      }
      await invalidateWebDavWorkspace(scope);
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '创建访问凭据失败') });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmReset() {
    if (!canManage || !resetTarget || mutating) return;
    const session = secretSession.current;
    setMutating(true);
    try {
      const res = await webdavApi.resetCredentialPassword(resetTarget.id);
      setResetTarget(null);
      if (session === secretSession.current && !document.hidden && scope === getMemoryCacheScope()) {
        setRevealedSecret(res);
      }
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
      {canManage && (
        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            创建凭据
          </Button>
        </div>
      )}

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
                              ? '为每个应用创建独立凭据。'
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
                              aria-busy={copyingId === cred.id}
                              disabled={copyingId !== null}
                              render={<Button type="button" variant="ghost" size="icon-sm" />}
                            >
                              {copyingId === cred.id ? <Spinner /> : <MoreHorizontal aria-hidden="true" />}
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
                                  <WorkspaceMenuItem
                                    icon={Copy}
                                    label="复制应用密码"
                                    disabled={!cred.passwordAvailable}
                                    aria-description={!cred.passwordAvailable ? '旧凭据需先重置应用密码' : undefined}
                                    shortcut={!cred.passwordAvailable ? '需先重置' : undefined}
                                    onClick={() => void handleCopyPassword(cred)}
                                  />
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
          dismissDisabled={submitting}
          footer={
            <DialogFooter>
              <Button type="button" variant="outline" disabled={submitting} onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" form="webdav-create-cred-form" disabled={submitting}>
                {submitting && <Spinner aria-hidden="true" />}
                创建凭据
              </Button>
            </DialogFooter>
          }
        >
          <form id="webdav-create-cred-form" className="space-y-4" onSubmit={handleCreate}>
            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-app" className="text-xs font-medium">
                应用名称
              </label>
              <WorkspaceInput
                appearance="surface"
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
                placeholder="例如脚本猫"
                maxLength={80}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-user" className="text-xs font-medium">
                用户名
              </label>
              <WorkspaceInput
                appearance="surface"
                id="webdav-cred-user"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="留空自动生成"
                maxLength={64}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="webdav-cred-root" className="text-xs font-medium">
                授权目录
              </label>
              <WorkspaceInput
                appearance="surface"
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
                目录不存在时自动创建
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
                    <SelectItem value="readwrite">读写</SelectItem>
                    <SelectItem value="readonly">只读</SelectItem>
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
            <DialogFooter>
              <Button type="button" onClick={() => setRevealedSecret(null)}>
                完成
              </Button>
            </DialogFooter>
          }
        >
          <div className="space-y-3">
            {[
              { id: 'address', label: '访问地址', value: revealedSecret.credential.accessUrl },
              { id: 'username', label: '用户名', value: revealedSecret.credential.username },
              { id: 'password', label: '应用密码', value: revealedSecret.appPassword },
            ].map(({ id, label, value }) => (
              <div key={id} className="space-y-1.5">
                <label className="text-xs font-medium" htmlFor={`webdav-generated-${id}`}>{label}</label>
                <div className="flex items-center gap-2">
                  {id === 'password' ? (
                    <WorkspaceSecretInput
                      id="webdav-generated-password"
                      label={label}
                      appearance="surface"
                      value={value}
                      readOnly
                      onChange={() => undefined}
                    />
                  ) : (
                    <WorkspaceInput id={`webdav-generated-${id}`} appearance="surface" value={value} readOnly />
                  )}
                  <ActionTooltip
                    label={`复制${label}`}
                    trigger={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`复制${label}`}
                        onClick={() => void copyText(value, `已复制${label}`)}
                      >
                        <Copy aria-hidden="true" />
                      </Button>
                    }
                  />
                </div>
              </div>
            ))}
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
              重置后旧密码立即失效，请同步更新「{resetTarget?.appName}」的客户端密码。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutating}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={mutating} onClick={() => void handleConfirmReset()}>
              {mutating && <Spinner aria-hidden="true" />}
              确认重置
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
              撤销「{revokeTarget?.appName}」（{revokeTarget?.username}）后将立即停止访问，已有文件保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutating}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={mutating}
              onClick={() => void handleConfirmRevoke()}
            >
              {mutating && <Spinner aria-hidden="true" />}
              确认撤销
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
