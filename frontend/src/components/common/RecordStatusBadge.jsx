import { Badge } from '@/components/reui/badge';

const statuses = {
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

export function RecordStatusBadge({ children, tone }) {
  const variants = {
    amber: 'warning-light',
    purple: 'info-light',
    teal: 'success-light',
    green: 'success-light',
    neutral: 'outline',
    red: 'destructive-light',
  };
  return (
    <Badge variant={variants[tone ?? statuses[children] ?? 'neutral'] ?? 'outline'}>
      {children}
    </Badge>
  );
}
