import { cn } from '@/lib/utils';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useWorkspaceTabRail } from './WorkspaceTabs';

export function SegmentedControl({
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
}) {
  const rail = useWorkspaceTabRail({
    value: hidden ? undefined : active,
    appearance,
    density,
    className: cn(
      appearance === 'pill' ? 'h-8 items-center' : 'flex-wrap justify-start',
      className,
    ),
  });
  if (hidden) return null;
  return (
    <ToggleGroup
      {...rail.props}
      value={[active]}
      multiple={false}
      onValueChange={([value]) => value && select(value)}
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
        } = typeof item === 'string' ? { value: item, label: item } : item;
        return (
          <ToggleGroupItem
            key={value}
            value={value}
            disabled={disabled}
            data-glide-row={value}
            className="min-w-0"
          >
            {text}
          </ToggleGroupItem>
        );
      })}
      {rail.selected}
      {rail.hover}
    </ToggleGroup>
  );
}
