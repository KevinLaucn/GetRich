import type { ShortcutBinding, ShortcutKey } from './bindings.ts';

export interface CanHandleShortcutOptions {
  allowCheckbox?: boolean;
  allowEditable?: boolean;
  ignoreRepeat?: boolean;
}

export interface ShortcutNativeEventLike {
  isComposing?: boolean;
  keyCode?: number;
}

export interface ShortcutEventLike {
  defaultPrevented: boolean;
  isComposing?: boolean;
  nativeEvent?: ShortcutNativeEventLike;
  keyCode?: number;
  repeat?: boolean;
  target: EventTarget | null;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  key?: string;
}

export interface ShortcutChordOptions {
  mod?: boolean;
  eventKey?: string;
}

export interface ListenForShortcutsOptions {
  capture?: boolean;
}

const modifierKeys: readonly ShortcutKey[] = ['Ctrl', 'Meta', 'Alt', 'Shift'];

export function canHandleShortcut(
  event: ShortcutEventLike,
  { allowCheckbox = false, allowEditable = false, ignoreRepeat = true }: CanHandleShortcutOptions = {},
): boolean {
  const input = allowCheckbox ? 'input:not([type="checkbox"])' : 'input';
  const targetElement =
    event.target &&
    typeof event.target === 'object' &&
    'closest' in event.target &&
    typeof (event.target as { closest?: unknown }).closest === 'function'
      ? (event.target as { closest: (selector: string) => unknown })
      : null;
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    !event.nativeEvent?.isComposing &&
    event.keyCode !== 229 &&
    event.nativeEvent?.keyCode !== 229 &&
    !(ignoreRepeat && event.repeat) &&
    (allowEditable ||
      !targetElement?.closest(
        `${input},textarea,select,[contenteditable],[role="textbox"],[role="dialog"],[role="menu"]`,
      ))
  );
}

function matchesChord(
  event: ShortcutEventLike,
  keys: readonly ShortcutKey[],
  { mod = false, eventKey }: ShortcutChordOptions = {},
): boolean {
  const expected = eventKey ?? keys.find((key) => !modifierKeys.includes(key));
  if (!expected) return false;
  const key = expected === 'Esc' ? 'Escape' : expected;
  const modifiersMatch =
    Boolean(event.shiftKey) === keys.includes('Shift') &&
    Boolean(event.altKey) === keys.includes('Alt') &&
    (mod
      ? Boolean(event.ctrlKey || event.metaKey)
      : Boolean(event.ctrlKey) === keys.includes('Ctrl') &&
        Boolean(event.metaKey) === keys.includes('Meta'));
  return modifiersMatch && event.key?.toLowerCase() === key.toLowerCase();
}

export function matchShortcut<T extends Record<string, ShortcutBinding>>(
  event: ShortcutEventLike,
  bindings: T,
  options?: CanHandleShortcutOptions,
): (keyof T & string) | undefined {
  if (!canHandleShortcut(event, options)) return undefined;
  return (Object.keys(bindings) as Array<keyof T & string>).find((id) => {
    const binding = bindings[id];
    return (
      matchesChord(event, binding.keys, binding) ||
      binding.aliases?.some((keys) => matchesChord(event, keys))
    );
  });
}

export function listenForShortcuts(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  handler: (event: KeyboardEvent) => void,
  { capture = false }: ListenForShortcutsOptions = {},
): () => void {
  const listener = handler as unknown as EventListener;
  target.addEventListener('keydown', listener, capture);
  return () => target.removeEventListener('keydown', listener, capture);
}
