import { lazy, useMemo, useState } from 'react';
import { ContactRound, History, StickyNote } from 'lucide-react';
import {
  useRegisterContextTools,
  type ContextToolDefinition,
} from '@/components/common/context-panel';
import { Skeleton } from '@/components/ui/skeleton';
import { OptionalFeatureBoundary } from '@/components/common/OptionalFeatureBoundary';
import type { ContactSource } from './ContactProfile';
import type { DataSourceMode } from '@/config/data-source';

const ContactProfile = lazy(() =>
  import('./ContactProfile').then((m) => ({ default: m.ContactProfile })),
);
const contactFallback = (
  <div
    className="flex flex-col items-center gap-3 pt-1"
    aria-label="正在加载联系人面板"
    aria-busy="true"
  >
    <Skeleton className="size-14 rounded-full" />
    <Skeleton className="h-5 w-32" />
    <Skeleton className="h-4 w-40" />
    <Skeleton className="h-8 w-full" />
  </div>
);

export interface RecordContactPanelProps {
  canChat: boolean;
  route: string;
  dataSource: DataSourceMode;
  source?: ContactSource | null;
}

/**
 * 业务模块上下文工具注册器：
 * 通过全局 ContextPanelProvider 声明当前模块右侧工具栏与面板，不自建右侧面板或悬浮胶囊按钮。
 */
export function RecordContactPanel({ route, source, dataSource, canChat }: RecordContactPanelProps) {
  const [selection, setSelection] = useState<{ thread?: string; email: string }>();
  const tools = useMemo<readonly ContextToolDefinition[]>(() => {
    const views = [
      { id: 'contact', label: '联系人信息', icon: ContactRound },
      { id: 'history', label: '历史沟通记录', icon: History },
      { id: 'notes', label: '联系人备注', icon: StickyNote },
    ] as const;
    return views.map(({ id, label, icon }) => ({
      id,
      label,
      icon,
      render: ({ closeOverlay }) => (
        <OptionalFeatureBoundary label={label} fallback={contactFallback}>
          <ContactProfile
            canChat={canChat}
            view={id}
            source={source}
            route={route}
            dataSource={dataSource}
            onNavigate={closeOverlay}
            selectedEmail={selection?.thread === source?.id ? selection?.email : undefined}
            selectEmail={(email) => setSelection({ thread: source?.id, email })}
          />
        </OptionalFeatureBoundary>
      ),
    }));
  }, [route, source, dataSource, selection, canChat]);

  useRegisterContextTools(route, tools);
  return null;
}
