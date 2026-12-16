import type { ReactNode } from 'react';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';
import { cn } from '@/lib/utils';

export function EmptyTrayIllustration() {
  return (
    <svg
      viewBox="0 0 220 130"
      fill="none"
      aria-hidden="true"
      className="mb-3 h-28 w-48 text-muted-foreground"
    >
      {/* Outer isometric halo */}
      <path
        d="M36 62 L114 21 C122 17 132 17 140 21 L186 45 C194 49 194 57 186 61 L108 102 C100 106 90 106 82 102 L36 78 C28 74 28 66 36 62 Z"
        stroke="currentColor"
        strokeOpacity="0.14"
        strokeWidth="1.25"
      />
      {/* Inner dashed isometric mat */}
      <path
        d="M46 62 L114 27 C121 23 130 23 137 27 L176 47 C183 51 183 57 176 61 L108 96 C101 100 92 100 85 96 L46 76 C39 72 39 66 46 62 Z"
        stroke="currentColor"
        strokeOpacity="0.4"
        strokeWidth="1.4"
        strokeDasharray="5 4"
      />
      {/* Isometric shallow tray */}
      <path
        d="M66 56 L116 30 L158 52 L108 78 Z"
        fill="currentColor"
        fillOpacity="0.04"
        stroke="currentColor"
        strokeOpacity="0.55"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      {/* Tray inner bottom */}
      <path
        d="M78 56 L116 36 L146 52 L108 72 Z"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      {/* Tray front & right walls with center thumb cutout */}
      <path
        d="M66 56 L66 64 L108 86 L158 60 L158 52"
        stroke="currentColor"
        strokeOpacity="0.6"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M123 70 C127 72 132 72 136 69 L142 66"
        stroke="currentColor"
        strokeOpacity="0.55"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface ListEmptyProps {
  title?: string;
  description?: string;
  media?: ReactNode;
  centered?: boolean;
  isSearchResult?: boolean;
  action?: ReactNode;
  className?: string;
}

export function ListEmpty({
  title,
  description,
  media,
  centered = false,
  isSearchResult = false,
  action,
  className,
}: ListEmptyProps) {
  const resolvedTitle = title ?? (isSearchResult ? '没有匹配的搜索结果' : '暂无数据');
  const resolvedMedia = media !== undefined ? media : !isSearchResult ? <EmptyTrayIllustration /> : null;
  return (
    <Empty className={cn(centered && 'min-h-full justify-center', className)}>
      <EmptyHeader>
        {resolvedMedia}
        <EmptyTitle>{resolvedTitle}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  );
}
