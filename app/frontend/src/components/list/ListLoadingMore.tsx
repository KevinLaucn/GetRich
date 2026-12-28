import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';

export interface ListLoadingMoreProps {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  onLoadMore: () => void;
  endLabel?: string;
  className?: string;
}

export function ListLoadingMore({
  hasNextPage,
  isFetchingNextPage,
  isError,
  onLoadMore,
  endLabel = '已显示全部内容',
  className,
}: ListLoadingMoreProps) {
  if (!hasNextPage && !isFetchingNextPage && !isError) {
    return (
      <div className={className ?? 'py-3 text-center text-xs text-muted-foreground'}>
        {endLabel}
      </div>
    );
  }
  if (isError) {
    return (
      <div className={className ?? 'flex items-center justify-center gap-2 py-3 text-xs text-destructive'}>
        <span>加载下一页失败</span>
        <Button type="button" variant="outline" size="sm" onClick={onLoadMore}>
          重试
        </Button>
      </div>
    );
  }
  return (
    <div className={className ?? 'flex justify-center py-3'}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={isFetchingNextPage}
        onClick={onLoadMore}
      >
        {isFetchingNextPage ? <><Spinner aria-hidden="true" />正在加载…</> : '加载更多'}
      </Button>
    </div>
  );
}
