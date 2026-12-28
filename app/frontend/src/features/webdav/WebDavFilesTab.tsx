import { Spinner } from '@/components/ui/spinner';
import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  Download,
  Folder,
  FolderInput,
  FolderPlus,
  Home,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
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
import { FileType } from '@/components/reui/file-type';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Modal } from '@/components/common/Modal';
import { WorkspaceFileInput, WorkspaceSearch } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { notify } from '@/components/common/notifications';
import type { WebDavFileItemDto } from '@/services/http-client';
import { invalidateWebDavWorkspace, webdavApi, webdavFilesKey } from '@/services/webdav';
import {
  fileExtensionLabel,
  fileExtensionLower,
  formatWebDavBytes,
  parentDirectoryPath,
  webdavErrorMessage,
} from './webdav-format';

interface UploadTask {
  id: string;
  filename: string;
  directory: string;
  loaded: number;
  total: number;
  status: 'uploading' | 'error' | 'cancelled';
  error?: string;
  controller: AbortController;
}

export interface WebDavFilesTabProps {
  scope: string;
  canManage: boolean;
  storageHealthy: boolean;
  currentPath: string;
  onPathChange: (nextPath: string) => void;
}

function EntryIcon({ item }: { item: WebDavFileItemDto }) {
  if (item.kind === 'folder') {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center text-warning">
        <Folder className="size-4.5 fill-current/20" aria-hidden="true" />
      </span>
    );
  }
  const ext = fileExtensionLower(item.name);
  return <FileType name={item.name} extension={ext || undefined} size="sm" />;
}

export function WebDavFilesTab({
  scope,
  canManage,
  storageHealthy,
  currentPath,
  onPathChange,
}: WebDavFilesTabProps) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);

  const [renameTarget, setRenameTarget] = useState<WebDavFileItemDto | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);

  const [moveTarget, setMoveTarget] = useState<WebDavFileItemDto | null>(null);
  const [moveDestDir, setMoveDestDir] = useState('/');
  const [moveOverwrite, setMoveOverwrite] = useState(false);
  const [moving, setMoving] = useState(false);

  const [deleteTargets, setDeleteTargets] = useState<WebDavFileItemDto[]>([]);
  const [deleting, setDeleting] = useState(false);

  const [previewFile, setPreviewFile] = useState<WebDavFileItemDto | null>(null);
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filesQuery = useQuery({
    queryKey: webdavFilesKey(scope, currentPath, search.trim()),
    queryFn: ({ signal }) => webdavApi.listFiles(currentPath, search.trim(), signal),
    enabled: storageHealthy,
    staleTime: 15_000,
    retry: false,
  });

  const items = filesQuery.data?.items ?? [];
  const breadcrumbs = filesQuery.data?.breadcrumbs ?? [{ name: '根目录', path: '/' }];
  const folderCount = filesQuery.data?.folderCount ?? 0;
  const fileCount = filesQuery.data?.fileCount ?? 0;

  const allSelected = items.length > 0 && items.every((item) => selectedPaths.has(item.path));

  function clearSelection() {
    setSelectedPaths(new Set());
  }

  function navigateDir(nextPath: string) {
    setSearch('');
    clearSelection();
    onPathChange(nextPath);
  }

  async function refreshCurrentDir() {
    await queryClient.invalidateQueries({ queryKey: webdavFilesKey(scope, currentPath, search.trim()) });
    await filesQuery.refetch();
  }

  async function handleCreateFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || creatingFolder) return;
    const trimmed = folderName.trim();
    if (!trimmed) {
      notify.warning({ title: '请输入文件夹名称' });
      return;
    }
    setCreatingFolder(true);
    try {
      await webdavApi.createFolder({ parentPath: currentPath, name: trimmed });
      setCreateOpen(false);
      setFolderName('');
      await invalidateWebDavWorkspace(scope);
      notify.success({ title: `已创建文件夹「${trimmed}」` });
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '创建文件夹失败') });
    } finally {
      setCreatingFolder(false);
    }
  }

  async function handleRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !renameTarget || renaming) return;
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    try {
      await webdavApi.renameEntry({
        path: renameTarget.path,
        kind: renameTarget.kind,
        newName: trimmed,
      });
      setRenameTarget(null);
      clearSelection();
      await invalidateWebDavWorkspace(scope);
      notify.success({ title: '已重命名' });
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '重命名失败') });
    } finally {
      setRenaming(false);
    }
  }

  async function handleMove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !moveTarget || moving) return;
    setMoving(true);
    try {
      await webdavApi.moveEntry({
        path: moveTarget.path,
        kind: moveTarget.kind,
        targetDirectory: moveDestDir.trim() || '/',
        overwrite: moveOverwrite,
      });
      setMoveTarget(null);
      clearSelection();
      await invalidateWebDavWorkspace(scope);
      notify.success({ title: '移动成功' });
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '移动失败') });
    } finally {
      setMoving(false);
    }
  }

  async function confirmDelete() {
    if (!canManage || deleteTargets.length === 0 || deleting) return;
    setDeleting(true);
    try {
      await webdavApi.deleteEntries({
        items: deleteTargets.map((item) => ({ path: item.path, kind: item.kind })),
      });
      setDeleteTargets([]);
      clearSelection();
      await invalidateWebDavWorkspace(scope);
      notify.success({ title: '已删除所选项目' });
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '删除失败') });
    } finally {
      setDeleting(false);
    }
  }

  async function handleDownload(item: WebDavFileItemDto) {
    if (item.kind !== 'file' || downloadingPath) return;
    setDownloadingPath(item.path);
    try {
      const response = await webdavApi.downloadFile(item.path);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = item.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (error) {
      notify.error({ title: webdavErrorMessage(error, '下载文件失败') });
    } finally {
      setDownloadingPath(null);
    }
  }

  function handleUploadFiles(files: File[]) {
    if (!canManage || !storageHealthy || files.length === 0) return;
    for (const file of files) {
      if (file.size > 64 * 1024 * 1024) {
        notify.error({ title: `${file.name} 超过 64 MB 单文件上限` });
        continue;
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const controller = new AbortController();
      const targetDir = currentPath;
      setUploads((prev) => [
        ...prev,
        {
          id,
          filename: file.name,
          directory: targetDir,
          loaded: 0,
          total: file.size || 1,
          status: 'uploading',
          controller,
        },
      ]);

      void webdavApi
        .uploadFile(targetDir, file, {
          overwrite: true,
          signal: controller.signal,
          onProgress: (loaded, total) => {
            setUploads((prev) =>
              prev.map((task) =>
                task.id === id
                  ? { ...task, loaded, total: total > 0 ? total : task.total }
                  : task,
              ),
            );
          },
        })
        .then(async () => {
          setUploads((prev) => prev.filter((task) => task.id !== id));
          await invalidateWebDavWorkspace(scope);
          notify.success({ title: `已上传 ${file.name}` });
        })
        .catch((error: unknown) => {
          const aborted = error instanceof DOMException && error.name === 'AbortError';
          setUploads((prev) =>
            prev.map((task) =>
              task.id === id
                ? {
                    ...task,
                    status: aborted ? 'cancelled' : 'error',
                    error: aborted ? '已取消上传' : webdavErrorMessage(error, '上传失败'),
                  }
                : task,
            ),
          );
          if (!aborted) {
            notify.error({ title: `${file.name} 上传失败` });
          }
        });
    }
  }

  function renderEntryMenuItems(item: WebDavFileItemDto, kind: 'dropdown' | 'context') {
    return (
      <WorkspaceMenuContent kind={kind} align={kind === 'dropdown' ? 'end' : undefined}>
        {item.kind === 'folder' ? (
          <WorkspaceMenuItem
            icon={Folder}
            label="打开文件夹"
            onClick={() => navigateDir(item.path)}
          />
        ) : (
          <WorkspaceMenuItem
            icon={Download}
            label="下载文件"
            disabled={downloadingPath === item.path}
            onClick={() => void handleDownload(item)}
          />
        )}
        {canManage && (
          <>
            <WorkspaceMenuItem
              icon={Pencil}
              label="重命名"
              onClick={() => {
                setRenameTarget(item);
                setRenameValue(item.name);
              }}
            />
            <WorkspaceMenuItem
              icon={FolderInput}
              label="移动到…"
              onClick={() => {
                setMoveTarget(item);
                setMoveDestDir(parentDirectoryPath(item.path));
                setMoveOverwrite(false);
              }}
            />
            <DropdownMenuSeparator />
            <WorkspaceMenuItem
              icon={Trash2}
              label="删除"
              variant="destructive"
              onClick={() => setDeleteTargets([item])}
            />
          </>
        )}
      </WorkspaceMenuContent>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="目录路径" className="flex min-w-0 flex-wrap items-center gap-1">
          {breadcrumbs.map((crumb, index) => {
            const isLast = index === breadcrumbs.length - 1;
            return (
              <div key={crumb.path} className="flex items-center gap-1">
                {index > 0 && (
                  <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isLast}
                  onClick={() => navigateDir(crumb.path)}
                  className={isLast ? 'font-medium text-foreground opacity-100!' : 'text-muted-foreground'}
                >
                  {index === 0 && <Home className="size-3.5" aria-hidden="true" />}
                  <span className="max-w-44 truncate">{crumb.name}</span>
                </Button>
              </div>
            );
          })}
        </nav>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-44">
            <WorkspaceSearch
              appearance="surface"
              placeholder="搜索文件名…"
              aria-label="搜索 WebDAV 文件"
              value={search}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setSearch(event.target.value)}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!storageHealthy || filesQuery.isFetching}
            onClick={() => void refreshCurrentDir()}
          >
            {filesQuery.isFetching ? <Spinner className="size-3.5" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            刷新
          </Button>
          {canManage && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!storageHealthy}
                onClick={() => {
                  setFolderName('');
                  setCreateOpen(true);
                }}
              >
                <FolderPlus className="size-3.5" aria-hidden="true" />
                新建文件夹
              </Button>
              <WorkspaceFileInput
                ref={fileInputRef}
                aria-label="选择要上传的文件"
                onFiles={handleUploadFiles}
              />
              <Button
                type="button"
                size="sm"
                disabled={!storageHealthy}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="size-3.5" aria-hidden="true" />
                上传文件
              </Button>
            </>
          )}
        </div>
      </div>

      {uploads.length > 0 && (
        <Frame spacing="sm">
          <FramePanel fit className="space-y-2.5">
            {uploads.map((task) => {
              const pct = Math.min(100, Math.round((task.loaded / Math.max(1, task.total)) * 100));
              return (
                <div key={task.id} className="flex items-center gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-medium">{task.filename}</span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {task.status === 'uploading'
                          ? `${pct}% · ${formatWebDavBytes(task.loaded)} / ${formatWebDavBytes(task.total)}`
                          : task.error}
                      </span>
                    </div>
                    {task.status === 'uploading' && (
                      <Progress value={pct} />
                    )}
                  </div>
                  {task.status === 'uploading' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`取消上传 ${task.filename}`}
                      onClick={() => task.controller.abort()}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`关闭提示 ${task.filename}`}
                      onClick={() => setUploads((prev) => prev.filter((item) => item.id !== task.id))}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              );
            })}
          </FramePanel>
        </Frame>
      )}

      {!storageHealthy ? (
        <Alert variant="warning">
          <AlertTitle>存储服务暂不可用</AlertTitle>
          <AlertDescription>
            当前 Cloudflare R2 存储未连接或配置异常，暂时无法浏览或修改 WebDAV 文件。
          </AlertDescription>
        </Alert>
      ) : filesQuery.isError ? (
        <Alert variant="destructive">
          <AlertTitle>未能读取目录内容</AlertTitle>
          <AlertDescription>
            {webdavErrorMessage(filesQuery.error, '读取目录失败，请检查网络连接与 R2 状态。')}
          </AlertDescription>
          <AlertAction>
            <Button type="button" size="sm" variant="outline" onClick={() => void filesQuery.refetch()}>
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
                  <TableHead className="w-10 pl-3.5">
                    <Checkbox
                      aria-label="全选当前目录"
                      checked={allSelected}
                      disabled={items.length === 0}
                      onCheckedChange={(checked: boolean) => {
                        if (checked) {
                          setSelectedPaths(new Set(items.map((item) => item.path)));
                        } else {
                          clearSelection();
                        }
                      }}
                    />
                  </TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead className="w-28">大小</TableHead>
                  <TableHead className="w-40">修改时间</TableHead>
                  <TableHead className="w-24">类型</TableHead>
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {filesQuery.isPending ? (
                  Array.from({ length: 4 }).map((_, index) => (
                    <TableRow key={index}>
                      <TableCell className="pl-3.5">
                        <Skeleton className="size-4" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-48" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-14" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-24" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-12" />
                      </TableCell>
                      <TableCell />
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={6} className="py-10">
                      <Empty>
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <Folder className="size-4" aria-hidden="true" />
                          </EmptyMedia>
                          <EmptyTitle>{search.trim() ? '没有匹配的文件' : '此目录为空'}</EmptyTitle>
                          <EmptyDescription>
                            {search.trim()
                              ? '尝试更换文件名关键字或清空搜索条件。'
                              : canManage
                                ? '可以新建文件夹、上传文件，或使用访问凭据通过第三方 WebDAV 客户端同步。'
                                : '当前目录下暂无同步文件。'}
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((item) => {
                    const checked = selectedPaths.has(item.path);
                    return (
                      <ContextMenu key={item.path}>
                        <ContextMenuTrigger
                          render={
                            <TableRow data-state={checked ? 'selected' : undefined} />
                          }
                        >
                          <TableCell className="pl-3.5">
                            <Checkbox
                              aria-label={`选择 ${item.name}`}
                              checked={checked}
                              onCheckedChange={(next: boolean) => {
                                setSelectedPaths((prev) => {
                                  const copy = new Set(prev);
                                  if (next) copy.add(item.path);
                                  else copy.delete(item.path);
                                  return copy;
                                });
                              }}
                            />
                          </TableCell>
                          <TableCell className="max-w-0">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-auto max-w-full justify-start gap-2.5 px-1.5 py-1 font-normal"
                              onClick={() => {
                                if (item.kind === 'folder') {
                                  navigateDir(item.path);
                                } else {
                                  setPreviewFile(item);
                                }
                              }}
                            >
                              <EntryIcon item={item} />
                              <span className="truncate">{item.name}</span>
                            </Button>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground tabular-nums">
                            {item.kind === 'folder' ? '—' : formatWebDavBytes(item.sizeBytes)}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {item.modifiedAt ? (
                              <DateTimeText value={item.modifiedAt} mode="compact" />
                            ) : (
                              '—'
                            )}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            <Badge variant="outline">
                              {item.kind === 'folder' ? '文件夹' : fileExtensionLabel(item.name)}
                            </Badge>
                          </TableCell>
                          <TableCell className="pr-2 text-right">
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                aria-label={`操作 ${item.name}`}
                                render={<Button type="button" variant="ghost" size="icon-sm" />}
                              >
                                <MoreHorizontal className="size-4" aria-hidden="true" />
                              </DropdownMenuTrigger>
                              {renderEntryMenuItems(item, 'dropdown')}
                            </DropdownMenu>
                          </TableCell>
                        </ContextMenuTrigger>
                        {renderEntryMenuItems(item, 'context')}
                      </ContextMenu>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {folderCount} 个文件夹 · {fileCount} 个文件
        </span>
        {selectedPaths.size > 0 && (
          <div className="flex items-center gap-2">
            <span>已选择 {selectedPaths.size} 项</span>
            {canManage && (
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() =>
                  setDeleteTargets(items.filter((item) => selectedPaths.has(item.path)))
                }
              >
                <Trash2 className="size-3" aria-hidden="true" />
                删除所选
              </Button>
            )}
          </div>
        )}
      </div>

      {createOpen && (
        <Modal
          title="新建文件夹"
          close={() => setCreateOpen(false)}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" form="webdav-create-folder-form" disabled={creatingFolder}>
                {creatingFolder ? '创建中…' : '创建'}
              </Button>
            </div>
          }
        >
          <form id="webdav-create-folder-form" className="space-y-3" onSubmit={handleCreateFolder}>
            <div className="space-y-1.5">
              <label htmlFor="webdav-folder-name" className="text-xs font-medium">
                文件夹名称
              </label>
              <Input
                id="webdav-folder-name"
                value={folderName}
                onChange={(event) => setFolderName(event.target.value)}
                placeholder="例如：Tampermonkey"
                maxLength={255}
              />
            </div>
            <p className="text-xs text-muted-foreground">当前位置：{currentPath}</p>
          </form>
        </Modal>
      )}

      {renameTarget && (
        <Modal
          title="重命名"
          close={() => setRenameTarget(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setRenameTarget(null)}>
                取消
              </Button>
              <Button type="submit" form="webdav-rename-form" disabled={renaming}>
                {renaming ? <><Spinner aria-hidden="true" />保存中…</> : '保存'}
              </Button>
            </div>
          }
        >
          <form id="webdav-rename-form" className="space-y-3" onSubmit={handleRename}>
            <div className="space-y-1.5">
              <label htmlFor="webdav-rename-input" className="text-xs font-medium">
                新名称
              </label>
              <Input
                id="webdav-rename-input"
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                maxLength={255}
              />
            </div>
          </form>
        </Modal>
      )}

      {moveTarget && (
        <Modal
          title={`移动「${moveTarget.name}」`}
          close={() => setMoveTarget(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setMoveTarget(null)}>
                取消
              </Button>
              <Button type="submit" form="webdav-move-form" disabled={moving}>
                {moving ? '移动中…' : '确定移动'}
              </Button>
            </div>
          }
        >
          <form id="webdav-move-form" className="space-y-3" onSubmit={handleMove}>
            <div className="space-y-1.5">
              <label htmlFor="webdav-move-dir" className="text-xs font-medium">
                目标文件夹路径
              </label>
              <Input
                id="webdav-move-dir"
                value={moveDestDir}
                onChange={(event) => setMoveDestDir(event.target.value)}
                placeholder="例如：/ 或 /Backups"
                maxLength={512}
              />
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={moveOverwrite}
                onCheckedChange={(checked: boolean) => setMoveOverwrite(Boolean(checked))}
              />
              若目标位置已存在同名项则覆盖
            </label>
          </form>
        </Modal>
      )}

      {previewFile && (
        <Modal
          title={previewFile.name}
          close={() => setPreviewFile(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setPreviewFile(null)}>
                关闭
              </Button>
              <Button
                type="button"
                disabled={downloadingPath === previewFile.path}
                onClick={() => void handleDownload(previewFile)}
              >
                <Download className="size-3.5" aria-hidden="true" />
                {downloadingPath === previewFile.path ? '下载中…' : '下载文件'}
              </Button>
            </div>
          }
        >
          <div className="space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">文件路径</span>
              <span className="truncate font-mono text-xs">{previewFile.path}</span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">文件大小</span>
              <span className="tabular-nums">{formatWebDavBytes(previewFile.sizeBytes)}</span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">最后修改</span>
              <span>
                {previewFile.modifiedAt ? (
                  <DateTimeText value={previewFile.modifiedAt} mode="detail" />
                ) : (
                  '—'
                )}
              </span>
            </div>
            <p className="pt-2 text-xs text-muted-foreground">
              为保障账户安全，WebDAV 文件统一作为隔离附件下载，不在工作台页面内直接执行脚本或 HTML。
            </p>
          </div>
        </Modal>
      )}

      <AlertDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open: boolean) => {
          if (!open && !deleting) setDeleteTargets([]);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTargets.length === 1
                ? `确定删除「${deleteTargets[0].name}」？${deleteTargets[0].kind === 'folder' ? '该文件夹及其内部所有内容将被永久删除。' : '删除后无法恢复。'}`
                : `确定永久删除已选中的 ${deleteTargets.length} 项内容？包含文件夹时将一并删除内部文件。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
