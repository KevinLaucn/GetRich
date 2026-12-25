import { Tabs as TabsPrimitive } from '@base-ui/react/tabs';
import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ListGlide } from './ListGlide';
import { useListGlide, measureGlideRow } from '@/hooks/useListGlide';
import './workspace-tabs.css';

const TypedTabsList = TabsList as ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    'data-tab-appearance'?: string;
    'data-tab-density'?: string;
    'data-has-selection'?: boolean;
  }
>;
const TypedTabsTrigger = TabsTrigger as ComponentType<
  ComponentPropsWithoutRef<'button'> & { value: string; 'data-glide-row'?: string }
>;

const navigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

export interface UseWorkspaceTabRailOptions {
  className?: string;
  appearance?: string;
  density?: string;
  value?: string;
  /** Changes only when selectable row identity or order changes. */
  layoutKey?: string;
}

interface SelectedGlideRect {
  y: number;
  height: number;
  x?: number;
  width?: number;
}

export function useWorkspaceTabRail({
  className,
  appearance,
  density,
  value,
  layoutKey,
}: UseWorkspaceTabRailOptions = {}) {
  const { bindings, hover, clearHover } = useListGlide(undefined, { trackWidth: true });
  const track = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<SelectedGlideRect | null>(null);

  const selectionValue = useRef(value);
  const measureSelection = useRef<(() => void) | null>(null);
  const hasSelection = value !== undefined;

  // Tabs uses Base UI's native indicator. Radios and pressed buttons provide
  // the same visual glide without changing their selection semantics.
  // Selection changes only require one synchronous geometry measurement;
  // reconnect observation when the rail's row identity/order actually changes.
  useLayoutEffect(() => {
    selectionValue.current = value;
    measureSelection.current?.();
  }, [value]);
  useLayoutEffect(() => {
    const node = track.current;
    if (!hasSelection || !node) {
      setSelected(null);
      return;
    }
    const items = new Map(
      Array.from(node.querySelectorAll<HTMLElement>('[data-glide-row]'), (row) => [
        row.dataset.glideRow,
        row,
      ]),
    );
    const measure = () => {
      const item = items.get(selectionValue.current);
      if (!item) return setSelected(null);
      const next = measureGlideRow(item, node, true);
      setSelected((prev) =>
        prev &&
        prev.y === next.y &&
        prev.height === next.height &&
        prev.x === next.x &&
        prev.width === next.width
          ? prev
          : next,
      );
    };
    measureSelection.current = measure;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // Fixed-width rails still need measurements when a preceding item's size
    // changes (for example after font loading). Never observe only the parent.
    items.forEach((item) => observer.observe(item));
    return () => {
      measureSelection.current = null;
      observer.disconnect();
    };
  }, [hasSelection, layoutKey]);

  return {
    props: {
      ...bindings,
      ref: track,
      className: cn('workspace-tab-rail glide-list', className),
      'data-tab-appearance': appearance,
      'data-tab-density': density,
      'data-has-selection': value === undefined || !!selected,
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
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
          translate: `${selected.x ?? 0}px 0`,
        }}
      />
    ),
  };
}

export interface WorkspaceTabListProps extends ComponentPropsWithoutRef<'div'> {
  appearance?: string;
  density?: string;
  children: ReactNode;
}

export function WorkspaceTabList({
  className,
  appearance = 'pill',
  density,
  children,
  ...props
}: WorkspaceTabListProps) {
  const rail = useWorkspaceTabRail({ className, appearance, density });
  return (
    <TypedTabsList {...rail.props} {...props}>
      <TabsPrimitive.Indicator aria-hidden="true" className="workspace-tab-indicator" />
      {rail.hover}
      {children}
    </TypedTabsList>
  );
}

export interface WorkspaceTabProps extends ComponentPropsWithoutRef<'button'> {
  value: string;
}

export function WorkspaceTab({ value, ...props }: WorkspaceTabProps) {
  return <TypedTabsTrigger {...props} value={value} data-glide-row={value} />;
}

export { Tabs as WorkspaceTabs, TabsContent as WorkspaceTabPanel } from '@/components/ui/tabs';
