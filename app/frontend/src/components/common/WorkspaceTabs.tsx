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
}: UseWorkspaceTabRailOptions = {}) {
  const { bindings, hover, clearHover } = useListGlide(undefined, { trackWidth: true });
  const track = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<SelectedGlideRect | null>(null);

  // Tabs uses Base UI's native indicator. Radios and pressed buttons provide
  // the same visual glide without changing their selection semantics.
  useLayoutEffect(() => {
    const node = track.current;
    if (value === undefined || !node) return;
    const measure = () => {
      const item = Array.from(node.querySelectorAll<HTMLElement>('[data-glide-row]')).find(
        (row) => row.dataset.glideRow === String(value),
      );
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
