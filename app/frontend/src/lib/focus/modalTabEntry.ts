const openModal =
  ':is([data-slot="dialog-content"],[data-slot="sheet-content"],[data-slot="alert-dialog-content"])[data-open]';
const keyboardLayer =
  '[data-open]:is([role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-slot="select-content"],[data-slot="combobox-content"])';
const candidate = 'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]';
const nonModalLayer = '[data-keyboard-scope="non-modal"]';
export const hasOpenKeyboardLayer = (): boolean =>
  Array.from(document.querySelectorAll(keyboardLayer)).some(
    (layer) => !layer.matches(nonModalLayer) || layer.contains(document.activeElement),
  );

function isVisibleControl(node: HTMLElement): boolean {
  return (
    !node.matches(
      ':disabled,[aria-disabled="true"],[data-disabled],[data-base-ui-focus-guard],input[type="hidden"]',
    ) &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility === 'visible'
  );
}

export function enterOpenMenuOnArrow(event: KeyboardEvent): void {
  if (
    !['ArrowUp', 'ArrowDown'].includes(event.key) ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    (event.target instanceof Element &&
      event.target.closest('input,textarea,select,[contenteditable],[role="textbox"]'))
  )
    return;
  const layer = Array.from(document.querySelectorAll(keyboardLayer)).at(-1);
  if (!layer?.matches('[role="menu"]') || layer.contains(document.activeElement)) return;
  const items = Array.from(
    layer.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]'),
  ).filter(
    (node): node is HTMLElement =>
      node instanceof HTMLElement && node.closest('[role="menu"]') === layer && isVisibleControl(node),
  );
  const entry = event.key === 'ArrowUp' ? items.at(-1) : items[0];
  if (!entry) return;
  // A pointer-opened menu does not steal focus. Only the user's subsequent
  // direction key enters it; after that the library manages menu navigation.
  event.preventDefault();
  event.stopPropagation();
  entry.focus();
}

export function enterOpenModalOnTab(event: KeyboardEvent): void {
  if (
    event.key !== 'Tab' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return;
  const modal = Array.from(document.querySelectorAll(openModal)).at(-1);
  if (
    !modal ||
    modal.contains(document.activeElement) ||
    document.activeElement?.closest(keyboardLayer)
  )
    return;
  // Non-modal dialogs only capture a deliberate Tab from their own launcher.
  if (
    modal.matches(nonModalLayer) &&
    document.activeElement?.getAttribute('aria-controls') !== modal.id
  )
    return;
  const controls = Array.from(modal.querySelectorAll(candidate)).filter(
    (node): node is HTMLElement =>
      node instanceof HTMLElement &&
      isVisibleControl(node) &&
      (node.tabIndex >= 0 || (node.isContentEditable && !node.hasAttribute('tabindex'))),
  );
  event.preventDefault();
  (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
}
