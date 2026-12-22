import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  clampContextPanelWidth,
  DEFAULT_CONTEXT_PANEL_WIDTH,
  type ContextPanelPreferences,
  type ContextPanelState,
  type ContextToolDefinition,
} from './types';

export { clampContextPanelWidth };

const STORAGE_KEY = 'getrich.contextPanel.prefs';

function readStoredPreferences(): ContextPanelPreferences {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        open: false,
        width: DEFAULT_CONTEXT_PANEL_WIDTH,
        activeToolsByModule: {},
      };
    }
    const parsed = JSON.parse(raw) as Partial<ContextPanelPreferences>;
    return {
      open: parsed.open === true,
      width: clampContextPanelWidth(Number(parsed.width)),
      activeToolsByModule:
        parsed.activeToolsByModule && typeof parsed.activeToolsByModule === 'object'
          ? parsed.activeToolsByModule
          : {},
    };
  } catch {
    return {
      open: false,
      width: DEFAULT_CONTEXT_PANEL_WIDTH,
      activeToolsByModule: {},
    };
  }
}

function writeStoredPreferences(prefs: ContextPanelPreferences): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage unavailability
  }
}

const ContextPanelContext = createContext<ContextPanelState | null>(null);

export function ContextPanelProvider({
  moduleId,
  globalTools = [],
  children,
}: {
  moduleId: string;
  globalTools?: readonly ContextToolDefinition[];
  children: ReactNode;
}) {
  const [prefs, setPrefs] = useState<ContextPanelPreferences>(() => readStoredPreferences());
  const [toolsByModule, setToolsByModule] = useState<
    Record<string, readonly ContextToolDefinition[]>
  >({});
  const [dragging, setDragging] = useState(false);

  const updatePrefs = useCallback(
    (
      updater: (prev: ContextPanelPreferences) => ContextPanelPreferences,
      persist = true,
    ) => {
      setPrefs((prev) => {
        const next = updater(prev);
        if (persist) writeStoredPreferences(next);
        return next;
      });
    },
    [],
  );

  const registerModuleTools = useCallback(
    (targetModuleId: string, tools: readonly ContextToolDefinition[]) => {
      setToolsByModule((prev) => ({ ...prev, [targetModuleId]: tools }));
      return () => {
        setToolsByModule((prev) => {
          if (!(targetModuleId in prev)) return prev;
          const next = { ...prev };
          delete next[targetModuleId];
          return next;
        });
      };
    },
    [],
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
