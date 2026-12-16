import { Tooltip } from '@base-ui/react/tooltip';
import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { cn } from 'cn';
import { GLASS_LEAN } from '@/components/blocks/app-shell-31/components/shell-tokens';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { useContextPanel } from './ContextPanelProvider';

export function RightContextToolbar() {
  const { tools, open, activeToolId, toggleOpen, selectTool } = useContextPanel();

  if (tools.length === 0) return null;

  const topTools = tools.filter((tool) => tool.placement === 'top');
  const moduleTools = tools.filter((tool) => tool.placement !== 'top');

  const renderToolButton = (tool: (typeof tools)[number]) => {
    const Icon = tool.icon;
    const active = open && activeToolId === tool.id;
    return (
      <ActionTooltip
        key={tool.id}
        side="left"
        label={tool.label}
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={tool.label}
            aria-pressed={active}
            onClick={() => selectTool(tool.id)}
            className={cn(
              'size-8.5 rounded-lg transition-colors',
              active
                ? 'bg-(--shell-tint) text-(--shell-ink)'
                : 'text-(--shell-ink-soft) hover:text-(--shell-ink)',
            )}
          >
            <Icon className="size-4.5" aria-hidden="true" />
          </Button>
        }
      />
    );
  };

  return (
    <Tooltip.Provider delay={150}>
      <nav
        data-slot="right-context-toolbar"
        aria-label="上下文工具栏"
        className="flex min-h-0 shrink-0 flex-col pt-11"
      >
        <div className="relative flex min-h-0 w-[44px] flex-1 flex-col items-center gap-1.5 rounded-[calc(var(--radius)+12px)] bg-(--shell-rail-surface) py-2 shadow-(--shell-rail-shadow)">
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-0 rounded-[inherit] shadow-(--shell-rim)',
              GLASS_LEAN,
            )}
          />
          <ActionTooltip
            side="left"
            label={open ? '收起面板' : '展开面板'}
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-expanded={open}
                aria-label={open ? '收起上下文面板' : '展开上下文面板'}
                onClick={toggleOpen}
                className="size-8.5 rounded-lg text-(--shell-ink-soft) hover:text-(--shell-ink)"
              >
                {open ? (
                  <PanelRightClose className="size-4.5" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="size-4.5" aria-hidden="true" />
                )}
              </Button>
            }
          />

          <span aria-hidden="true" className="my-0.5 h-px w-5 bg-(--shell-line)" />

          <div className="flex flex-col items-center gap-1">
            {topTools.map(renderToolButton)}
            {moduleTools.map(renderToolButton)}
          </div>
        </div>
      </nav>
    </Tooltip.Provider>
  );
}
