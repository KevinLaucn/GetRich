import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Button } from '@/components/ui/button';

export interface ListErrorProps {
  title?: string;
  message?: string;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}

export function ListError({
  title = '加载失败',
  message = '暂时无法读取列表数据，请重试。',
  onRetry,
  retryLabel = '重试',
  className,
}: ListErrorProps) {
  return (
    <div className={className ?? 'p-3'}>
      <Alert variant="destructive">
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription className="flex items-center justify-between gap-3">
          <span>{message}</span>
          {onRetry ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          ) : null}
        </AlertDescription>
      </Alert>
    </div>
  );
}
