import type { AriaRole, ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useWorkspaceTabRail } from './WorkspaceTabs';

const TypedToggleGroup = ToggleGroup as ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    value?: string[];
    multiple?: boolean;
    onValueChange?: (value: string[]) => void;
    size?: string;
    variant?: string;
    spacing?: string | number;
    'data-tab-appearance'?: string;
    'data-tab-density'?: string;
    'data-has-selection'?: boolean;
  }
>;
const TypedToggleGroupItem = ToggleGroupItem as ComponentType<
  ComponentPropsWithoutRef<'button'> & {
    value: string;
    'data-glide-row'?: string;
  }
>;

export type SegmentedControlItem<TValue extends string = string> =
  | TValue
  | {
      value: TValue;
      label: ReactNode;
      disabled?: boolean;
    };

export interface SegmentedControlProps<TValue extends string = string> {
  items: ReadonlyArray<SegmentedControlItem<TValue>>;
  active: TValue;
  select: (value: TValue) => void;
  label?: string;
  hidden?: boolean;
  variant?: string;
  spacing?: string | number;
  className?: string;
  role?: AriaRole;
  appearance?: string;
  density?: string;
}

export function SegmentedControl<TValue extends string = string>({
  items,
  active,
  select,
  label,
  hidden,
  variant,
  spacing,
  className,
  role,
  appearance = 'segmented',
  density,
}: SegmentedControlProps<TValue>) {
  const rail = useWorkspaceTabRail({
    value: hidden ? undefined : active,
    layoutKey: JSON.stringify(items.map((item) => typeof item === 'string' ? item : item.value)),
    appearance,
    density,
    className: cn(
      appearance === 'pill' ? 'h-8 items-center' : 'flex-wrap justify-start',
      className,
    ),
  });
  if (hidden) return null;
  return (
    <TypedToggleGroup
      {...rail.props}
      value={[active]}
      multiple={false}
      onValueChange={([value]) => {
        if (value) select(value as TValue);
      }}
      size="sm"
      variant={variant}
      spacing={spacing}
      role={role}
      aria-label={label}
    >
      {items.map((item) => {
        const {
          value,
          label: text,
          disabled,
        } = typeof item === 'string'
          ? { value: item, label: item, disabled: undefined }
          : item;
        return (
          <TypedToggleGroupItem
            key={value}
            value={value}
            disabled={disabled}
            data-glide-row={value}
            className="min-w-0"
          >
            {text}
          </TypedToggleGroupItem>
        );
      })}
      {rail.selected}
      {rail.hover}
    </TypedToggleGroup>
  );
}
