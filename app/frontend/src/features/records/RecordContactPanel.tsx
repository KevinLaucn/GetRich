import { lazy, useMemo } from 'react';
import { ContactRound, History, StickyNote } from 'lucide-react';
import {
  useRegisterContextTools,
  type ContextToolDefinition,
} from '@/components/common/context-panel';
import { Skeleton } from '@/components/ui/skeleton';
import { OptionalFeatureBoundary } from '@/components/common/OptionalFeatureBoundary';
import type { ContactSource } from './ContactProfile';

const ContactProfile = lazy(() => import('./ContactProfile').then(m => ({ default: m.ContactProfile })));
const ContactHistoryView = lazy(() => import('./ContactProfile').then(m => ({ default: m.ContactHistoryView })));
const ContactNotesView = lazy(() => import('./ContactProfile').then(m => ({ default: m.ContactNotesView })));
const contactFallback = <Skeleton className="m-3 h-10" aria-label="正在加载联系人面板" aria-busy="true" />;

export interface RecordContactPanelProps {
  route: string;
  source?: ContactSource | null;
}

/**
 * 业务模块上下文工具注册器：
 * 通过全局 ContextPanelProvider 声明当前模块右侧工具栏与面板，不自建右侧面板或悬浮胶囊按钮。
 */
export function RecordContactPanel({ route, source }: RecordContactPanelProps) {
  const tools = useMemo<readonly ContextToolDefinition[]>(() => {
    const base: ContextToolDefinition[] = [
      {
        id: 'contact',
        label: '联系人信息',
        icon: ContactRound,
        render: () => (
          <OptionalFeatureBoundary label="联系人信息" fallback={contactFallback}>
            <ContactProfile source={source} route={route} />
          </OptionalFeatureBoundary>
        ),
      },
    ];
    if (route === 'mail' || route === 'chat') {
      base.push(
        {
          id: 'history',
          label: '历史沟通记录',
          icon: History,
          render: () => (
            <OptionalFeatureBoundary label="历史沟通记录" fallback={contactFallback}>
              <ContactHistoryView source={source} />
            </OptionalFeatureBoundary>
          ),
        },
        {
          id: 'notes',
          label: '联系人备注',
          icon: StickyNote,
          render: () => (
            <OptionalFeatureBoundary label="联系人备注" fallback={contactFallback}>
              <ContactNotesView source={source} />
            </OptionalFeatureBoundary>
          ),
        },
      );
    }
    return base;
  }, [route, source]);

  useRegisterContextTools(route, tools);
  return null;
}
