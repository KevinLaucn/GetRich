// The split switches at 40rem inclusive. Reserve the first whole pixel above
// that boundary before docking a context panel, including with enlarged text.
export function workspaceSplitMinWidth() {
  return Math.floor(40 * parseFloat(getComputedStyle(document.documentElement).fontSize)) + 1;
}
