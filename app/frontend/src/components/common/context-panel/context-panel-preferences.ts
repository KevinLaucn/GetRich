import {
  clampContextPanelWidth,
  DEFAULT_CONTEXT_PANEL_WIDTH,
  type ContextPanelPreferences,
} from './types.ts';

const LEGACY_KEY = 'getrich.contextPanel.prefs';
const STORAGE_PREFIX = 'getrich.contextPanel.prefs:v2:';

const defaults = (): ContextPanelPreferences => ({
  open: false,
  width: DEFAULT_CONTEXT_PANEL_WIDTH,
  activeToolsByModule: {},
});

/** UI preference, not a query cache. Persist only the exact owner-scoped layout. */
export function contextPanelPreferenceKey(scope: string): string {
  return STORAGE_PREFIX + JSON.stringify(scope);
}

function validated(raw: string): ContextPanelPreferences {
  const parsed = JSON.parse(raw) as Partial<ContextPanelPreferences> | null;
  if (!parsed || typeof parsed !== 'object') return defaults();
  const active = parsed.activeToolsByModule;
  const tools = Object.fromEntries(
    active && typeof active === 'object' && !Array.isArray(active)
      ? Object.entries(active).filter(([key, value]) => /^[a-z0-9:_-]{1,100}$/i.test(key) && typeof value === 'string' && value.length <= 100).slice(0, 50)
      : [],
  );
  return { open: parsed.open === true, width: clampContextPanelWidth(Number(parsed.width)), activeToolsByModule: tools };
}

export function readContextPanelPreferences(scope: string): ContextPanelPreferences {
  if (!scope) return defaults();
  try {
    const raw = globalThis.localStorage?.getItem(contextPanelPreferenceKey(scope));
    if (raw) return validated(raw);
    // The old global width is a device-level layout preference. It is safe to
    // migrate only the width, never another owner's open/active tool state.
    const legacy = globalThis.localStorage?.getItem(LEGACY_KEY);
    if (legacy) return { ...defaults(), width: validated(legacy).width };
  } catch {
    // Ignore corrupted or inaccessible preference storage.
  }
  return defaults();
}

export function writeContextPanelPreferences(scope: string, prefs: ContextPanelPreferences): void {
  if (!scope) return;
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    storage.setItem(contextPanelPreferenceKey(scope), JSON.stringify(prefs));
    storage.removeItem(LEGACY_KEY);
  } catch {
    // Ignore storage unavailability, preserving in-memory UI behavior.
  }
}
