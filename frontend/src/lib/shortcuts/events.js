const modifierKeys = ['Ctrl', 'Meta', 'Alt', 'Shift'];

export function canHandleShortcut(
  event,
  { allowCheckbox = false, allowEditable = false, ignoreRepeat = true } = {},
) {
  const input = allowCheckbox ? 'input:not([type="checkbox"])' : 'input';
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    !event.nativeEvent?.isComposing &&
    event.keyCode !== 229 &&
    event.nativeEvent?.keyCode !== 229 &&
    !(ignoreRepeat && event.repeat) &&
    (allowEditable ||
      !event.target?.closest?.(
        `${input},textarea,select,[contenteditable],[role="textbox"],[role="dialog"],[role="menu"]`,
      ))
  );
}

function matchesChord(event, keys, { mod = false, eventKey } = {}) {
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

export function matchShortcut(event, bindings, options) {
  if (!canHandleShortcut(event, options)) return undefined;
  return Object.keys(bindings).find((id) => {
    const binding = bindings[id];
    return (
      matchesChord(event, binding.keys, binding) ||
      binding.aliases?.some((keys) => matchesChord(event, keys))
    );
  });
}

export function listenForShortcuts(target, handler, { capture = false } = {}) {
  target.addEventListener('keydown', handler, capture);
  return () => target.removeEventListener('keydown', handler, capture);
}
