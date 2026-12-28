import { Spinner } from '@/components/ui/spinner';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, RefreshCw } from 'lucide-react';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import type { WebDavActivityItemDto } from '@/services/http-client';
import { webdavActivityKey, webdavApi } from '@/services/webdav';
import { formatWebDavBytes, webdavErrorMessage } from './webdav-format';

export interface WebDavActivityTabProps {
  scope: string;
}

const errorLabels: Record<string, string> = {
  invalid_or_revoked_credential: '凭据无效或已撤销',
  r2_not_configured: 'R2 存储未配置',
  readonly_credential: '只读凭据禁止写入',
  outside_authorized_directory: '越权访问授权目录之外的路径',
  access_denied: '访问被拒绝',
  resource_not_found: '目标不存在',
  method_or_target_conflict: '方法不支持或目标状态冲突',
  parent_or_state_conflict: '父目录不存在或冲突',
  precondition_failed: '条件校验失败',
  payload_too_large: '文件体积超出限制',
  operation_failed: '操作未能完成',
};

export function WebDavActivityTab({ scope }: WebDavActivityTabProps) {
  const [extraItems, setExtraItems] = useState<WebDavActivityItemDto[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [extraCursor, setExtraCursor] = useState<string | null | undefined>(undefined);

  const activityQuery = useQuery({
    queryKey: webdavActivityKey(scope),
    queryFn: ({ signal }) => webdavApi.listActivity({ limit: 50 }, signal),
    staleTime: 15_000,
    retry: false,
  });

  const baseItems = activityQuery.data?.items ?? [];
  const items = extraItems.length > 0 ? [...baseItems, ...extraItems] : baseItems;
  const nextCursor =
    extraCursor !== undefined ? extraCursor : activityQuery.data?.nextCursor ?? null;

  async function refreshLogs() {
    setExtraItems([]);
    setExtraCursor(undefined);
    await activityQuery.refetch();
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await webdavApi.listActivity({ limit: 50, cursor: nextCursor });
      setExtraItems((prev) => [...prev, ...res.items]);
      setExtraCursor(res.nextCursor ?? null);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          保留最近 30 天（最多 1,000 条）WebDAV 协议访问与管理操作审计记录，不包含密码与文件内容。
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={activityQuery.isFetching}
          onClick={() => void refreshLogs()}
        >
          {activityQuery.isFetching ? <Spinner className="size-3.5" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
          刷新
        </Button>
      </div>

      {activityQuery.isError ? (
        <Alert variant="destructive">
          <AlertTitle>未能读取活动记录</AlertTitle>
          <AlertDescription>
            {webdavErrorMessage(activityQuery.error, '读取访问审计记录失败，请重试。')}
          </AlertDescription>
          <AlertAction>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void refreshLogs()}
            >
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
                  <TableHead className="w-36 pl-4">应用名称</TableHead>
                  <TableHead className="w-28">请求方法</TableHead>
                  <TableHead>文件路径</TableHead>
                  <TableHead className="w-36">访问时间</TableHead>
                  <TableHead className="w-24">操作结果</TableHead>
                  <TableHead className="w-48">错误摘要</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activityQuery.isPending ? (
                  Array.from({ length: 4 }).map((_, idx) => (
                    <TableRow key={idx}>
                      <TableCell className="pl-4">
                        <Skeleton className="h-4 w-24" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-16" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-48" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-24" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-14" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-28" />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={6} className="py-10">
                      <Empty>
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <Activity className="size-4" aria-hidden="true" />
                          </EmptyMedia>
                          <EmptyTitle>暂无活动记录</EmptyTitle>
                          <EmptyDescription>
                            客户端开始同步或通过控制台修改文件后，记录会显示在这里。
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell className="pl-4 font-medium">{item.appName}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-mono">
                          {item.method}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-72 truncate font-mono text-xs">
                        {item.requestPath}
                        {item.byteSize != null && (
                          <span className="ml-2 text-muted-foreground">
                            ({formatWebDavBytes(item.byteSize)})
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <DateTimeText value={item.occurredAt} mode="compact" />
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            item.outcome === 'succeeded'
                              ? 'success-light'
                              : item.outcome === 'denied'
                                ? 'warning-light'
                                : 'destructive-light'
                          }
                        >
                          {item.outcome === 'succeeded'
                            ? '成功'
                            : item.outcome === 'denied'
                              ? '拒绝'
                              : '失败'}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-52 truncate text-xs text-muted-foreground">
                        {item.errorSummary
                          ? errorLabels[item.errorSummary] ?? item.errorSummary
                          : '—'}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      )}

      {nextCursor && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? <><Spinner aria-hidden="true" />加载中…</> : '加载更多记录'}
          </Button>
        </div>
      )}
    </div>
  );
}
