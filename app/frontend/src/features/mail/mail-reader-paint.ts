/** Give the text a rendering opportunity before starting optional media work.
 * No millisecond sleep; abandoned readers cancel both frame callbacks. */
export function afterMailReaderPaint(run: () => void): () => void {
  let second: number | undefined;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(run);
  });
  return () => {
    cancelAnimationFrame(first);
    if (second !== undefined) cancelAnimationFrame(second);
  };
}
