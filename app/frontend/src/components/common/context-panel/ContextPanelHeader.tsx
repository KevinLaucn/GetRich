import { cn } from 'cn';
import { panelGradientHeader, panelHeaderTitle } from '@/components/common/workspace-panel-chrome';
import type { ContextToolDefinition } from './types';

export interface ContextPanelHeaderProps {
  tool: ContextToolDefinition;
}

export function ContextPanelHeader({ tool }: ContextPanelHeaderProps) {
  const Icon = tool.icon;
  return (
    <header
      className={cn(
        panelGradientHeader,
        'flex min-h-9 shrink-0 items-center rounded-(--radius-assistant-header) px-3',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon className="size-4 shrink-0 text-(--shell-ink-soft)" aria-hidden="true" />
        <h2 className={cn(panelHeaderTitle, 'm-0 truncate leading-none')}>{tool.label}</h2>
      </div>
    </header>
  );
}
