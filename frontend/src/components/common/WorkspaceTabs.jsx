import { Tabs as TabsPrimitive } from '@base-ui/react/tabs';
import { useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ListGlide } from './ListGlide';
import { useListGlide, measureGlideRow } from '@/hooks/useListGlide';
import './workspace-tabs.css';

const navigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

export function useWorkspaceTabRail({ className, appearance, density, value } = {}) {
  const { bindings, hover, clearHover } = useListGlide(undefined, { trackWidth: true });
  const track = useRef(null);
  const [selected, setSelected] = useState(null);

  // Tabs uses Base UI's native indicator. Radios and pressed buttons provide
  // the same visual glide without changing their selection semantics.
  useLayoutEffect(() => {
    const node = track.current;
    if (value === undefined || !node) return;
    const measure = () => {
      const item = [...node.querySelectorAll('[data-glide-row]')].find(
        (row) => row.dataset.glideRow === String(value),
      );
      if (!item) return setSelected(null);
      const next = measureGlideRow(item, node, true);
      setSelected((prev) =>
        prev && Object.keys(next).every((key) => prev[key] === next[key]) ? prev : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.querySelectorAll('[data-glide-row]').forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, [value]);

  return {
    props: {
      ...bindings,
      ref: track,
      className: cn('workspace-tab-rail glide-list', className),
      'data-tab-appearance': appearance,
      'data-tab-density': density,
      'data-has-selection': value === undefined || !!selected,
      onKeyDown(event) {
        if (navigationKeys.has(event.key)) clearHover();
      },
    },
    hover: <ListGlide hover={hover} className="workspace-tab-hover" />,
    selected: selected && (
      <span
        aria-hidden="true"
        className="workspace-tab-indicator"
        style={{
          top: selected.y,
          width: selected.width,
          height: selected.height,
          translate: `${selected.x}px 0`,
        }}
      />
    ),
  };
}

export function WorkspaceTabList({ className, appearance = 'pill', density, children, ...props }) {
  const rail = useWorkspaceTabRail({ className, appearance, density });
  return (
    <TabsList {...rail.props} {...props}>
      <TabsPrimitive.Indicator aria-hidden="true" className="workspace-tab-indicator" />
      {rail.hover}
      {children}
    </TabsList>
  );
}

export function WorkspaceTab({ value, ...props }) {
  return <TabsTrigger {...props} value={value} data-glide-row={value} />;
}

export { Tabs as WorkspaceTabs, TabsContent as WorkspaceTabPanel } from '@/components/ui/tabs';
