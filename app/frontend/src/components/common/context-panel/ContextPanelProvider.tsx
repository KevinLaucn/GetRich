import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  clampContextPanelWidth,
  type ContextPanelPreferences,
  type ContextPanelState,
  type ContextToolDefinition,
} from './types';

export { clampContextPanelWidth };

import { getActiveCacheScopeKey } from '@/lib/query-client';
import { readContextPanelPreferences, writeContextPanelPreferences } from './context-panel-preferences';

const ContextPanelContext = createContext<ContextPanelState | null>(null);

export function ContextPanelProvider({
  moduleId,
  scopeKey,
  globalTools = [],
  children,
}: {
  moduleId: string;
  scopeKey: string;
  globalTools?: readonly ContextToolDefinition[];
  children: ReactNode;
}) {
  const initialPrefs = useMemo(() => readContextPanelPreferences(scopeKey), [scopeKey]);
  const [preferenceState, setPreferenceState] = useState(() => ({ scope: scopeKey, prefs: initialPrefs }));
  const prefs = preferenceState.scope === scopeKey ? preferenceState.prefs : initialPrefs;
  const [toolState, setToolState] = useState<{ scope: string; tools: Record<string, readonly ContextToolDefinition[]> }>({ scope: scopeKey, tools: {} });
  const toolsByModule = toolState.scope === scopeKey ? toolState.tools : {};
  const [dragging, setDragging] = useState(false);

  // The prop is derived from App's owner before any child can hydrate. A scope
  // switch never renders another owner's saved active tool or module tools.
  useLayoutEffect(() => {
    setPreferenceState(prev => prev.scope === scopeKey ? prev : { scope: scopeKey, prefs: initialPrefs });
    setToolState(prev => prev.scope === scopeKey ? prev : { scope: scopeKey, tools: {} });
    setDragging(false);
  }, [scopeKey, initialPrefs]);

  const updatePrefs = useCallback(
    (
      updater: (prev: ContextPanelPreferences) => ContextPanelPreferences,
      persist = true,
    ) => {
      setPreferenceState((prev) => {
        if (!scopeKey || scopeKey !== getActiveCacheScopeKey()) return prev;
        const next = updater(prev.scope === scopeKey ? prev.prefs : initialPrefs);
        if (persist) writeContextPanelPreferences(scopeKey, next);
        return prev.scope === scopeKey && prev.prefs === next ? prev : { scope: scopeKey, prefs: next };
      });
    },
    [scopeKey, initialPrefs],
  );

  const registerModuleTools = useCallback(
    (targetModuleId: string, tools: readonly ContextToolDefinition[]) => {
      setToolState((prev) => {
        if (scopeKey !== getActiveCacheScopeKey()) return prev;
        return { scope: scopeKey, tools: { ...(prev.scope === scopeKey ? prev.tools : {}), [targetModuleId]: tools } };
      });
      return () => {
        setToolState((prev) => {
          if (prev.scope !== scopeKey || prev.tools[targetModuleId] !== tools) return prev;
          const next = { ...prev.tools };
          delete next[targetModuleId];
          return { ...prev, tools: next };
        });
      };
    },
    [scopeKey],
  );

  const moduleTools = useMemo(() => toolsByModule[moduleId] ?? [], [toolsByModule, moduleId]);

  const tools = useMemo(
    () => [...globalTools, ...moduleTools],
    [globalTools, moduleTools],
  );

  const defaultToolId = moduleTools[0]?.id ?? tools[0]?.id ?? null;

  const activeToolId = useMemo(() => {
    if (tools.length === 0) return null;
    const saved = prefs.activeToolsByModule[moduleId];
    if (saved && tools.some((t) => t.id === saved)) return saved;
    return defaultToolId;
  }, [defaultToolId, moduleId, prefs.activeToolsByModule, tools]);

  const activeTool = useMemo(
    () => (activeToolId ? tools.find((t) => t.id === activeToolId) ?? null : null),
    [activeToolId, tools],
  );

  const setOpen = useCallback(
    (open: boolean) => {
      updatePrefs((prev) => (prev.open === open ? prev : { ...prev, open }));
    },
    [updatePrefs],
  );

  const toggleOpen = useCallback(() => {
    updatePrefs((prev) => ({ ...prev, open: !prev.open }));
  }, [updatePrefs]);

  const selectTool = useCallback(
    (toolId: string) => {
      updatePrefs((prev) => {
        const currentTool = prev.activeToolsByModule[moduleId] ?? defaultToolId;
        if (prev.open && currentTool === toolId) {
          return { ...prev, open: false };
        }
        return {
          ...prev,
          open: true,
          activeToolsByModule: {
            ...prev.activeToolsByModule,
            [moduleId]: toolId,
          },
        };
      });
    },
    [defaultToolId, moduleId, updatePrefs],
  );

  useEffect(() => {
    if (!prefs.open || tools.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const hasUpperLayer = Boolean(
        document.querySelector(
          '[role="dialog"][data-open], [role="alertdialog"][data-open], [role="menu"][data-open], [data-slot="dialog-content"][data-open], [data-slot="popover-content"][data-open]',
        ),
      );
      if (hasUpperLayer) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [prefs.open, setOpen, tools.length]);

  const setWidth = useCallback(
    (width: number, options?: { persist?: boolean }) => {
      const clamped = clampContextPanelWidth(width);
      const persist = options?.persist !== false;
      updatePrefs(
        (prev) => (prev.width === clamped ? prev : { ...prev, width: clamped }),
        persist,
      );
    },
    [updatePrefs],
  );

  const value = useMemo<ContextPanelState>(
    () => ({
      moduleId,
      tools,
      open: prefs.open && tools.length > 0,
      width: prefs.width,
      activeToolId,
      activeTool,
      dragging,
      setOpen,
      toggleOpen,
      selectTool,
      setWidth,
      setDragging,
      registerModuleTools,
    }),
    [
      activeTool,
      activeToolId,
      dragging,
      moduleId,
      prefs.open,
      prefs.width,
      registerModuleTools,
      selectTool,
      setOpen,
      setWidth,
      toggleOpen,
      tools,
    ],
  );

  return <ContextPanelContext.Provider value={value}>{children}</ContextPanelContext.Provider>;
}

export function useContextPanel(): ContextPanelState {
  const ctx = useContext(ContextPanelContext);
  if (!ctx) {
    throw new Error('useContextPanel must be used within ContextPanelProvider');
  }
  return ctx;
}

export function useRegisterContextTools(
  moduleId: string,
  tools: readonly ContextToolDefinition[],
): void {
  const { registerModuleTools } = useContextPanel();
  useEffect(() => registerModuleTools(moduleId, tools), [moduleId, registerModuleTools, tools]);
}
