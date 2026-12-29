import { SlidersHorizontal } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from '@/components/ui/item';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import {
  dashboardModules,
  defaultDashboardModules,
  normalizeDashboardModules,
} from '../dashboard-layout';

export interface DashboardLayoutSheetProps {
  enabled: readonly string[];
  onChange: (modules: string[]) => boolean;
}

export function DashboardLayoutSheet({ enabled, onChange }: DashboardLayoutSheetProps) {
  const update = (modules: readonly string[]): void => {
    if (!onChange(normalizeDashboardModules(modules))) notify.error({ title: '未能保存布局' });
  };
  async function copy(): Promise<void> {
    const scopeKey = getMemoryCacheScope();
    try {
      await navigator.clipboard.writeText(
        JSON.stringify({ version: 1, modules: enabled }, null, 2),
      );
      notify.success({ title: '已复制布局配置', scopeKey });
    } catch {
      notify.error({ title: '无法访问剪贴板', scopeKey });
    }
  }
  return (
    <Sheet>
      <SheetTrigger render={<Button size="sm" variant="outline" />}>
        <SlidersHorizontal data-icon="inline-start" aria-hidden="true" /> 自定义首页
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>自定义首页</SheetTitle>
          <SheetDescription>
            显示模块 · 已启用 {enabled.length}/{dashboardModules.length}
          </SheetDescription>
        </SheetHeader>
        <ItemGroup className="min-h-0 flex-1 overflow-y-auto px-4">
          {dashboardModules.map(({ id, label, wide }) => {
            const checked = enabled.includes(id);
            return (
              <Item key={id} role="listitem" variant="outline" size="sm">
                <ItemContent>
                  <ItemTitle>{label}</ItemTitle>
                </ItemContent>
                <ItemActions>
                  <Badge variant="outline">{wide ? '2 列' : '1 列'}</Badge>
                  <Switch
                    aria-label={label}
                    checked={checked}
                    onCheckedChange={(next: boolean) =>
                      update(next ? [...enabled, id] : enabled.filter((key) => key !== id))
                    }
                  />
                </ItemActions>
              </Item>
            );
          })}
        </ItemGroup>
        <SheetFooter>
          <div className="flex flex-wrap justify-between gap-2">
            <Button size="sm" variant="outline" onClick={() => update(defaultDashboardModules)}>
              恢复默认
            </Button>
            <Button size="sm" onClick={copy}>
              复制布局配置
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
