import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import { Badge } from '@/components/reui/badge';

export type RecordStatusTone = 'amber' | 'purple' | 'teal' | 'green' | 'neutral' | 'red';

const TypedBadge = Badge as ComponentType<
  ComponentPropsWithoutRef<'span'> & { variant?: string; size?: string; radius?: string }
>;

const statuses: Record<string, RecordStatusTone> = {
  待确认: 'amber',
  待报价: 'amber',
  等设计稿: 'purple',
  生产中: 'purple',
  待发货: 'teal',
  已发货: 'green',
  待补货: 'amber',
  充足: 'green',
  已报价: 'teal',
  潜在客户: 'purple',
  老客户: 'green',
  跟进中: 'teal',
};

const variants: Record<RecordStatusTone, string> = {
  amber: 'warning-light',
  purple: 'info-light',
  teal: 'success-light',
  green: 'success-light',
  neutral: 'outline',
  red: 'destructive-light',
};

export interface RecordStatusBadgeProps {
  children: ReactNode;
  tone?: RecordStatusTone;
}

export function RecordStatusBadge({ children, tone }: RecordStatusBadgeProps) {
  const statusTone: RecordStatusTone =
    tone ??
    (typeof children === 'string' && Object.hasOwn(statuses, children)
      ? statuses[children]
      : 'neutral');
  return <TypedBadge variant={variants[statusTone] ?? 'outline'}>{children}</TypedBadge>;
}
