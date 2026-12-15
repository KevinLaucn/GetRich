import type { WorkspaceRoute } from '@/config/navigation';

export interface DashboardModule {
  id: string;
  label: string;
  wide?: boolean;
  route?: WorkspaceRoute;
  optional?: boolean;
}

export const dashboardModules: readonly DashboardModule[] = [
  { id: 'sales', label: '销售总额' },
  { id: 'orders', label: '订单数量' },
  { id: 'inquiries', label: '新增询价' },
  { id: 'newCustomers', label: '新增客户' },
  { id: 'trend', label: '销售趋势', wide: true },
  { id: 'channels', label: '订单概览' },
  { id: 'quotes', label: '询价与报价', route: 'quotes' },
  { id: 'tasks', label: '待办任务', wide: true },
  { id: 'messages', label: '沟通中心' },
  { id: 'customers', label: '客户概览', route: 'contacts' },
  { id: 'inventory', label: '库存预警', optional: true },
  { id: 'rates', label: '参考汇率', optional: true },
  { id: 'traffic', label: '网站流量', wide: true, optional: true },
  { id: 'products', label: '商品销售排行', wide: true, optional: true },
  { id: 'integrations', label: '集成服务状态', optional: true },
];

export const defaultDashboardModules: readonly string[] = dashboardModules
  .filter(({ optional }) => !optional)
  .map(({ id }) => id);

export function normalizeDashboardModules(value: unknown): string[] {
  if (!Array.isArray(value)) return [...defaultDashboardModules];
  return dashboardModules.map(({ id }) => id).filter((id) => value.includes(id));
}
