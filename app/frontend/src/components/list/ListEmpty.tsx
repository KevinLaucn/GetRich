import type { ReactNode } from 'react';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';

export interface ListEmptyProps {
  title?: string;
  description?: string;
  isSearchResult?: boolean;
  action?: ReactNode;
  className?: string;
}

export function ListEmpty({
  title,
  description,
  isSearchResult = false,
  action,
  className,
}: ListEmptyProps) {
  const resolvedTitle = title ?? (isSearchResult ? '没有匹配的搜索结果' : '暂无数据');
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyTitle>{resolvedTitle}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {action}
    </Empty>
  );
}
