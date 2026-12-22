// Compare the visible part of the message header with the actual reader viewport.
// Intersection alone also counts cards hidden beneath fixed, floating controls.
export function isMailHeaderVisible(
  element: Element,
  viewport: Element,
  frame = viewport.getBoundingClientRect(),
): boolean {
  const box = element.getBoundingClientRect();
  const left = Math.max(0, box.left, frame.left);
  const top = Math.max(0, box.top, frame.top);
  const right = Math.min(window.innerWidth, box.right, frame.right);
  const bottom = Math.min(window.innerHeight, box.bottom, frame.bottom);
  if (document.visibilityState !== 'visible' ||
      right - left < 2 || bottom - top < Math.min(12, box.height)) return false;
  // Test interior points instead of a bounding-box corner outside rounded cards.
  return [0.25, 0.5, 0.75].some((portion) => {
    const hit = document.elementFromPoint(left + (right - left) * portion, (top + bottom) / 2);
    return hit !== null && element.contains(hit);
  });
}
