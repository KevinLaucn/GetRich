import { useRef, useState, type ChangeEvent } from 'react';
import { ListError } from '@/components/list';
import { useQuery } from '@tanstack/react-query';
import {
  Download,
  Eye,
  FileArchive,
  FileImage,
  FileText,
  Mail,
  Trash2,
  Upload,
} from 'lucide-react';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/reui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  crmScopeKey,
  deleteCrmFileApi,
  fetchCrmFilesApi,
  resolveCrmMode,
  uploadCrmFileApi,
  type CrmDataProfile,
} from '@/services/crm';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { mailThreadPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { notify } from '@/components/common/notifications';
import type { CrmFileDto } from '@/generated/api/types.gen';

export interface ContactFilesTabProps {
  kind: 'contact' | 'company';
  recordId: string;
  profile: CrmDataProfile;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function FileTypeIcon({ mime, filename }: { mime: string; filename: string }) {
  const lower = filename.toLowerCase();
  if (mime.startsWith('image/') || lower.endsWith('.ai') || lower.endsWith('.eps')) {
    return <FileImage className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (mime.includes('zip') || lower.endsWith('.zip')) {
    return <FileArchive className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

export function ContactFilesTab({ kind, recordId, profile }: ContactFilesTabProps) {
  const [search, setSearch] = useState('');
  const [channel, setChannel] = useState('all');
  const [fileType, setFileType] = useState('all');
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const scope = crmScopeKey();
  const isLive = resolveCrmMode(profile) === 'live';

  const filesQuery = useQuery({
    queryKey: queryKeys.crm.files(scope, kind, recordId, search.trim(), channel, fileType),
    queryFn: ({ signal }) =>
      fetchCrmFilesApi(
        kind,
        recordId,
        {
          search: search.trim() || undefined,
          channel: channel === 'all' ? undefined : channel,
          fileType: fileType === 'all' ? undefined : fileType,
        },
        profile,
        signal,
      ),
    staleTime: cachePolicies.crmList.staleTime,
    gcTime: cachePolicies.crmList.gcTime,
  });

  async function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      notify.error({ title: '单个文件不能超过 10 MB' });
      return;
    }
    setUploading(true);
    try {
      const contentBase64 = await fileToBase64(file);
      await uploadCrmFileApi({
        contactId: kind === 'contact' ? recordId : undefined,
        companyId: kind === 'company' ? recordId : undefined,
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        contentBase64,
      });
      notify.success({ title: '文件已上传' });
    } catch {
      notify.error({ title: '文件上传失败，请稍后重试' });
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(file: CrmFileDto) {
    if (file.sourceChannel !== 'manual') return;
    try {
      await deleteCrmFileApi(file.id);
      notify.success({ title: '已删除客户文件' });
    } catch {
      notify.error({ title: '删除失败' });
    }
  }

  const files = filesQuery.data?.files ?? [];

  return (
    <>
      <Frame spacing="sm">
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <FrameTitle>客户文件</FrameTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-48 max-w-full">
              <WorkspaceSearch
                appearance="surface"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索文件名…"
                aria-label="搜索客户文件"
              />
            </div>
            <Select value={channel} onValueChange={setChannel}>
              <SelectTrigger className="w-32" aria-label="来源筛选">
                <SelectValue>
                  {channel === 'all' ? '全部来源' : channel === 'email' ? '邮件附件' : '手动上传'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">全部来源</SelectItem>
                  <SelectItem value="email">邮件附件</SelectItem>
                  <SelectItem value="manual">手动上传</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <Select value={fileType} onValueChange={setFileType}>
              <SelectTrigger className="w-32" aria-label="类型筛选">
                <SelectValue>
                  {fileType === 'all'
                    ? '全部类型'
                    : fileType === 'image'
                      ? '图片/设计稿'
                      : fileType === 'pdf'
                        ? 'PDF'
                        : fileType === 'archive'
                          ? '压缩包'
                          : '文档'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">全部类型</SelectItem>
                  <SelectItem value="image">图片/设计稿</SelectItem>
                  <SelectItem value="pdf">PDF</SelectItem>
                  <SelectItem value="archive">压缩包</SelectItem>
                  <SelectItem value="doc">文档</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            {isLive && (
              <>
                <input
                  ref={inputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => void handleFileSelect(e)}
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={uploading}
                  onClick={() => inputRef.current?.click()}
                >
                  <Upload className="size-4" />
                  {uploading ? '上传中…' : '上传文件'}
                </Button>
              </>
            )}
          </div>
        </FrameHeader>

        <FramePanel className="flex flex-col gap-2">
          {!isLive ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              连接账号后，可在这里查看邮件附件和上传的文件。
            </p>
          ) : filesQuery.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : filesQuery.isError && !filesQuery.data ? (
            <ListError message="暂时无法读取客户文件。" onRetry={() => void filesQuery.refetch()} />
          ) : files.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">暂无关联文件。</p>
          ) : (
            files.map((file) => (
              <div
                key={file.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <FileTypeIcon mime={file.mimeType} filename={file.filename} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{file.filename}</span>
                      <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                        {file.sourceChannel === 'email' ? '邮件附件' : '手动上传'}
                      </Badge>
                    </div>
                    <p className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                      <span>{formatByteSize(file.byteSize)}</span>
                      <span>·</span>
                      <DateTimeText value={file.createdAt} mode="compact" />
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {file.previewSupported && file.mimeType.startsWith('image/') && (
                    <ImageLightbox
                      src={file.downloadUrl}
                      name={file.filename}
                      trigger={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`预览 ${file.filename}`}
                        >
                          <Eye className="size-3.5" />
                        </Button>
                      }
                    />
                  )}
                  {file.previewSupported && file.mimeType === 'application/pdf' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`预览 ${file.filename}`}
                      onClick={() => window.open(file.downloadUrl, '_blank', 'noopener,noreferrer')}
                    >
                      <Eye className="size-3.5" />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`下载 ${file.filename}`}
                    onClick={() => {
                      const a = document.createElement('a');
                      a.href = file.downloadUrl;
                      a.download = file.filename;
                      a.click();
                    }}
                  >
                    <Download className="size-3.5" />
                  </Button>
                  {file.threadId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="打开原始邮件"
                      onClick={() => navigateTo(mailThreadPath(file.threadId!))}
                    >
                      <Mail className="size-3.5" />
                    </Button>
                  )}
                  {file.sourceChannel === 'manual' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除 ${file.filename}`}
                      onClick={() => void handleDelete(file)}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </FramePanel>
      </Frame>
    </>
  );
}
