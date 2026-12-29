import { createContext, useContext, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { cn } from 'cn';
import { panelHeader, panelHeaderTitle } from '@/components/common/workspace-panel-chrome';
import type { ContextToolDefinition } from './types';

export interface ContextPanelHeaderProps {
  tool: ContextToolDefinition;
  actionRef?: Ref<HTMLDivElement>;
}

export const PanelActionTarget = createContext<HTMLDivElement | null>(null);

// Actions follow the mounted tool and use its own query and navigation context.
export function ContextPanelAction({ children }: { children: ReactNode }) {
  const target = useContext(PanelActionTarget);
  return target ? createPortal(children, target) : null;
}

export function ContextPanelHeader({ tool, actionRef }: ContextPanelHeaderProps) {
  const Icon = tool.icon;
  return (
    <header className={cn(panelHeader, 'px-(--space-workspace-toolbar-inline)')}>
      <div className="flex min-w-0 items-center gap-2">
        <Icon className="size-4 shrink-0 text-(--shell-ink-soft)" aria-hidden="true" />
        <h2 className={cn(panelHeaderTitle, 'm-0 truncate leading-none')}>{tool.label}</h2>
      </div>
      <div ref={actionRef} className="ms-auto flex shrink-0 items-center empty:hidden" />
    </header>
  );
}
