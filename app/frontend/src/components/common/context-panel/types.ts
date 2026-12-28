import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

export const DEFAULT_CONTEXT_PANEL_WIDTH = 320;
export const MIN_CONTEXT_PANEL_WIDTH = 280;
export const MAX_CONTEXT_PANEL_WIDTH = 480;

export function clampContextPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_CONTEXT_PANEL_WIDTH;
  return Math.min(MAX_CONTEXT_PANEL_WIDTH, Math.max(MIN_CONTEXT_PANEL_WIDTH, Math.round(width)));
}

export interface ContextToolDefinition {
  id: string;
  label: string;
  icon: LucideIcon;
  badge?: string | number;
  placement?: 'top' | 'module';
  render: (options: { closeOverlay?: () => void }) => ReactNode;
}

export interface ContextPanelPreferences {
  open: boolean;
  width: number;
  activeToolsByModule: Record<string, string>;
}

export interface ContextPanelState {
  moduleId: string;
  tools: readonly ContextToolDefinition[];
  open: boolean;
  width: number;
  activeToolId: string | null;
  activeTool: ContextToolDefinition | null;
  dragging: boolean;
  setOpen: (open: boolean) => void;
  toggleOpen: () => void;
  selectTool: (toolId: string) => void;
  setWidth: (width: number, options?: { persist?: boolean }) => void;
  setDragging: (dragging: boolean) => void;
  registerModuleTools: (moduleId: string, tools: readonly ContextToolDefinition[]) => () => void;
}
