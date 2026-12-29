import { useLayoutEffect, useState } from 'react';

// A desktop window can lose space to both the directory and the context panel.
// Observe the pane itself, including when it mounts after a loading state.
export function useWorkspaceWidth(enabled = true) {
  const [element, ref] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element || !enabled) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, enabled]);
  return { ref, width };
}
