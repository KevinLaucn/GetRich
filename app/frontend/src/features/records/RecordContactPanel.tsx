import { useMemo } from 'react';
import { ContactRound, History, StickyNote } from 'lucide-react';
import {
  useRegisterContextTools,
  type ContextToolDefinition,
} from '@/components/common/context-panel';
import {
  ContactHistoryView,
  ContactNotesView,
  ContactProfile,
  type ContactSource,
} from './ContactProfile';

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
        render: () => <ContactProfile source={source} route={route} />,
      },
    ];
    if (route === 'mail' || route === 'chat') {
      base.push(
        {
          id: 'history',
          label: '历史沟通记录',
          icon: History,
          render: () => <ContactHistoryView source={source} />,
        },
        {
          id: 'notes',
          label: '联系人备注',
          icon: StickyNote,
          render: () => <ContactNotesView source={source} />,
        },
      );
    }
    return base;
  }, [route, source]);

  useRegisterContextTools(route, tools);
  return null;
}
